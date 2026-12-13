import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const key = "pacmahs.workspace.layouts";
const makePanel = (id) => ({ kind: "panel", id });
const backup = (name, id = "battery") =>
  JSON.stringify({
    version: 1,
    active: makePanel(id),
    saved: [{ name, tree: makePanel(id) }],
  });
async function withPage(callback, viewport = { width: 1200, height: 800 }) {
  const page = await fixture.browser.newPage({ viewport });
  try {
    await page.goto(fixture.url);
    await page.locator("#dock article").first().waitFor();
    await callback(page);
  } finally {
    await page.close();
  }
}

test("import and delete require an explicit in-app confirmation", async () =>
  withPage(async (page) => {
    const data = {
      name: "backup.json",
      mimeType: "application/json",
      buffer: Buffer.from(backup("Match")),
    };
    await page.locator("#file").setInputFiles(data);
    await page.locator("#confirm-dialog button[value=cancel]").click();
    assert.equal(await page.locator("#dock article").count(), 6);
    await page.locator("#file").setInputFiles(data);
    await page.locator("#confirm-dialog button[value=accept]").click();
    await page.locator('[data-panel="battery"]:only-child').waitFor();
    const picker = page.locator("#layouts");
    await picker.selectOption({ label: "Match" });
    await page.locator("#delete").click();
    await page.keyboard.press("Escape");
    assert.equal(
      await picker.locator("option").filter({ hasText: "Match" }).count(),
      1,
    );
    await page.locator("#delete").click();
    await page.locator("#confirm-dialog button[value=accept]").click();
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelector("#layouts").options).some(
          (o) => o.text === "Match",
        ),
    );
    assert.equal(await page.locator("#dock article").count(), 1);
  }));

test("desktop export sends only JSON to the bounded native writer and reports the result", async () =>
  withPage(async (page) => {
    const exports = [];
    await page.exposeFunction("recordExport", (cmd, args) => {
      exports.push({ cmd, args });
      return "/Fixture Downloads/PAcmaHS-layouts.json";
    });
    await page.evaluate(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        invoke: (cmd, args) => window.recordExport(cmd, args),
      };
    });
    await page.locator("summary").click();
    await page.locator("#export").click();
    await page.waitForFunction(() =>
      document
        .querySelector("#notice")
        .textContent.includes("/Fixture Downloads/"),
    );
    assert.equal(exports.length, 1);
    assert.equal(exports[0].cmd, "export_layout_backup");
    assert.equal(exports[0].args.recovery, false);
    assert.deepEqual(Object.keys(exports[0].args).sort(), [
      "contents",
      "recovery",
    ]);
    assert.equal(JSON.parse(exports[0].args.contents).version, 1);
  }));

for (const variant of ["newer-version", "one-bad-panel"]) {
  test(
    "normal edits preserve unreadable storage and explicit recovery archives it: " +
      variant,
    async () =>
      withPage(async (page) => {
        const malformed = JSON.parse(backup("Valid layout"));
        if (variant === "newer-version") malformed.version = 2;
        else
          malformed.saved.push({
            name: "Bad layout",
            tree: makePanel("unsupported"),
          });
        const original = JSON.stringify(malformed, null, 3);
        await page.evaluate(
          ([key, raw]) => localStorage.setItem(key, raw),
          [key, original],
        );
        await page.reload();
        await page.locator('[data-panel="head"] button.close').click();
        assert.equal(
          await page.evaluate((k) => localStorage.getItem(k), key),
          original,
        );
        await page.locator("#repair-storage").click();
        await page.keyboard.press("Escape");
        assert.equal(
          await page.evaluate((k) => localStorage.getItem(k), key),
          original,
        );
        await page.locator("#repair-storage").click();
        await page.locator("#confirm-dialog [value=accept]").click();
        await page.locator("#repair-storage").waitFor({ state: "hidden" });
        const read = () =>
          page.evaluate(
            (k) => ({
              data: JSON.parse(localStorage.getItem(k)),
              copies: Object.keys(localStorage)
                .filter((n) => n.startsWith(k + ".recovery."))
                .map((n) => localStorage.getItem(n)),
            }),
            key,
          );
        assert.deepEqual((await read()).copies, [original]);
        assert.equal((await read()).data.version, 1);
        await page.reload();
        await page.locator("summary").click();
        await page.locator("#export-raw").waitFor();
        assert.deepEqual((await read()).copies, [original]);
        assert.equal(await page.locator('[data-panel="head"]').count(), 0);
      }),
  );
}

test("compact pane heights survive saving, reload and preset switching without changing the wide grid", async () =>
  withPage(
    async (page) => {
      const panel = page.locator('[data-panel="joints"]');
      const height = () => panel.evaluate((el) => el.offsetHeight);
      const before = await height();
      const divider = page.locator("#dock > .split > .gutter");
      await divider.press("ArrowDown");
      const changed = await height();
      assert(changed > before);
      await page.locator("#save").click();
      await page.locator("#name").fill("Compact match");
      await page.locator("#save-dialog .primary").click();
      const saved = await page.evaluate(
        (k) => JSON.parse(localStorage.getItem(k)),
        key,
      );
      assert.deepEqual(saved.active, saved.saved[0].tree);
      assert.deepEqual(saved.compact, saved.saved[0].compact);
      await page.reload();
      await panel.waitFor();
      assert.equal(await height(), changed);
      await page.locator("#layouts").selectOption({ label: "Диагностика" });
      await page.locator("#layouts").selectOption({ label: "Compact match" });
      assert.equal(await height(), changed);
      await page.setViewportSize({ width: 1400, height: 850 });
      await page.waitForFunction(
        () => document.querySelector("#dock").dataset.compact === "false",
      );
      assert.equal(
        await page
          .locator("#dock > .split > .gutter")
          .getAttribute("aria-valuenow"),
        "72",
      );
      await page.setViewportSize({ width: 800, height: 600 });
      await page.waitForFunction(
        () => document.querySelector("#dock").dataset.compact === "true",
      );
      assert.equal(await height(), changed);
    },
    { width: 800, height: 600 },
  ));

test("an unchanged drop in the compact stack preserves pane heights and the wide tree", async () =>
  withPage(
    async (page) => {
      const status = page.locator('#dock [data-panel="joints"]');
      const camera = page.locator('#dock [data-panel="camera"]');
      const readSaved = () =>
        page.evaluate((k) => JSON.parse(localStorage.getItem(k)), key);
      await page.locator("#dock > .split > .gutter").press("ArrowDown");
      const saved = await readSaved();
      assert.ok(saved.compact.length);
      const dragCamera = async (edge) => {
        const handle = await camera.locator(".panel-header").boundingBox();
        const target = await status.boundingBox();
        await page.mouse.move(handle.x + handle.width / 2, handle.y + 12);
        await page.mouse.down();
        await page.mouse.move(
          target.x + target.width / 2,
          edge === "bottom" ? target.y + target.height - 10 : target.y + 10,
          { steps: 5 },
        );
        const slot = page.locator('[data-dock-slot="camera"]');
        if (edge === "top") await slot.waitFor();
        else
          assert.equal(
            await slot.count(),
            0,
            "an unchanged drop needs no slot",
          );
        await page.mouse.up();
        assert.equal(await page.locator(".panel-drag-preview").count(), 0);
      };

      // Camera is already immediately below Robot Status.
      await dragCamera("bottom");
      assert.deepEqual(await readSaved(), saved);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('#dock[data-compact="false"]').waitFor();
      assert.ok(
        (await status.boundingBox()).x < (await camera.boundingBox()).x,
      );
      await page.setViewportSize({ width: 800, height: 600 });
      await page.locator('#dock[data-compact="true"]').waitFor();

      await dragCamera("top");
      await page.reload();
      assert.ok(
        (await camera.boundingBox()).y < (await status.boundingBox()).y,
      );
    },
    { width: 800, height: 600 },
  ));

test("reopening a named layout preserves working edits and Update targets it by stable name", async () =>
  withPage(async (page) => {
    await page.locator("#save").click();
    await page.locator("#name").fill("Match");
    await page.locator("#save-dialog .primary").click();
    await page.locator('[data-panel="head"] button.close').click();
    await page.reload();
    await page.locator("#update").waitFor();
    assert.equal(
      await page.locator("#layouts option:checked").textContent(),
      "Match",
    );
    assert.equal(await page.locator('[data-panel="head"]').count(), 0);
    await page.locator("#update").click();
    const saved = await page.evaluate(
      (k) => JSON.parse(localStorage.getItem(k)),
      key,
    );
    assert.deepEqual(saved.active, saved.saved[0].tree);
    saved.saved.unshift({ name: "Unrelated", tree: makePanel("motion") });
    await page.evaluate(
      ([key, raw]) => localStorage.setItem(key, raw),
      [key, JSON.stringify(saved)],
    );
    await page.reload();
    assert.equal(
      await page.locator("#layouts option:checked").textContent(),
      "Match",
    );
    await page.locator("#layouts").selectOption({ label: "Текущая" });
    await page.reload();
    await page.locator("#dock").waitFor();
    assert.equal(await page.locator("#update").isVisible(), false);
  }));

test("Services is still reachable and panel headers have no placement button", () =>
  withPage(async (page) => {
    assert.equal(
      await page.locator(".panel-header button:not(.close)").count(),
      0,
    );
    await page.locator('[data-status="Services"]').click();
    await page.getByText("Диагностика сервисов недоступна").waitFor();
  }));
