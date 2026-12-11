import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";
const fixture = workspaceBrowser();
async function withPanel(viewport, fn) {
  const page = await fixture.browser.newPage({ viewport });
  try {
    await page.goto(fixture.url);
    await page.locator("#layouts").selectOption({ label: "Карта моторов K1" });
    await page.locator(".mi-head").waitFor();
    await fn(page);
  } finally {
    await page.close();
  }
}
test("all 22 CAD drives are reachable independently by keyboard, offline means no readings", () =>
  withPanel({ width: 1240, height: 820 }, async (page) => {
    const calls = page.locator(".mi-call");
    assert.equal(await calls.count(), 22);
    assert.equal(await page.locator(".mi-zones path").count(), 22);
    for (const call of await calls.all()) {
      await call.focus();
      await page.keyboard.press("Enter");
      assert.equal(await call.getAttribute("aria-pressed"), "true");
      assert.match(
        await page.locator(".mi-detail h3").innerText(),
        new RegExp(
          "#" + (await call.getAttribute("data-mi-id")).padStart(2, "0"),
        ),
      );
    }
    assert.equal(
      await page
        .locator(".mi-detail dd")
        .allTextContents()
        .then((v) => v.every((x) => x === "—")),
      true,
    );
    await page.locator('.mi-zones path[data-mi-id="19"]').click();
    assert.match(await page.locator(".mi-detail h3").innerText(), /19/);
  }));
test("pin settings persist; temperature alerts survive current-only mode and both threshold boundaries", () =>
  withPanel({ width: 1280, height: 800 }, async (page) => {
    await page.locator("#demo").click();
    await page.locator("[data-mi-mode]").selectOption("current");
    await page.getByText("Пороги температуры", { exact: true }).click();
    await page.locator('[name="warning"]').fill("42");
    await page.locator('[name="error"]').fill("45");
    await page.getByRole("button", { name: "Применить" }).click();
    const warn = page.locator('.mi-call[data-mi-id="3"]');
    const error = page.locator('.mi-call[data-mi-id="4"]');
    assert.equal(await warn.getAttribute("data-level"), "warning");
    assert.equal(await error.getAttribute("data-level"), "error");
    assert.ok(
      (
        await error.locator('[data-parameter="temperature"]').textContent()
      ).includes("45 °C"),
    );
    assert.ok(
      (
        await error.locator('[data-parameter="current"]').textContent()
      ).includes("—"),
    );
    await page.locator('[data-alert="4"]').click();
    assert.match(await page.locator(".mi-detail h3").innerText(), /04/);
    await page.getByText("Отображать всегда", { exact: true }).click();
    await page.locator('[data-mi-pin="position"]').check();
    assert.equal(
      await page.locator('.mi-call [data-parameter="position"]').count(),
      22,
    );
    await page.locator('[name="error"]').fill("40");
    await page.getByRole("button", { name: "Применить" }).click();
    assert.match(
      await page.locator("[data-mi-note]").textContent(),
      /предупреждение </,
    );
    assert.equal(await error.getAttribute("data-level"), "error");
    await page.reload();
    await page.locator(".mi-call").first().waitFor();
    assert.equal(await page.locator("[data-mi-mode]").inputValue(), "current");
    assert.equal(await page.locator('[name="error"]').inputValue(), "45");
    assert.equal(
      await page.locator('.mi-call [data-parameter="position"]').count(),
      22,
    );
    assert.equal(await page.locator("[data-alert]").count(), 0);
  }));
test("module can be added and closed without changing the preset; narrow rail does not overflow", () =>
  withPanel({ width: 490, height: 580 }, async (page) => {
    const graphic = page.locator(".mi-mini");
    await page.locator("#demo").click();
    for (const item of await page.locator(".mi-options summary").all())
      await item.click();
    const over = await page
      .locator(".mi")
      .evaluate((e) => e.scrollWidth - e.clientWidth);
    assert.ok(over <= 1, "module overflow " + over);
    assert.ok((await graphic.boundingBox()).height >= 140);
    assert.equal(await page.locator(".mi-rowbtn:visible").count(), 22);
    assert.ok(
      (await page
        .locator(".mi-rowbtn strong")
        .first()
        .evaluate((e) => parseFloat(getComputedStyle(e).fontSize))) >= 11,
    );
    await page.locator('.mi-rowbtn[data-mi-id="3"]').focus();
    await page.keyboard.press("Space");
    assert.equal(
      await page
        .locator('.mi-rowbtn[data-mi-id="3"]')
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await page
        .locator('.mi-rowbtn[data-mi-id="3"]')
        .evaluate((e) => e === document.activeElement),
      true,
    );
    const labelScale = await page
      .locator(".mi-minitag")
      .first()
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    assert.ok(labelScale >= 10, "actual rendered ID font: " + labelScale);
    await page.locator('[data-panel="motors"] .close').click();
    assert.equal(await page.locator('[data-panel="motors"]').count(), 0);
    await page.locator("#add").selectOption("motors");
    await graphic.waitFor();
  }));

test("docking next to Camera keeps readable motor IDs and restores the panel after reload", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1570, height: 965 },
  });
  try {
    await page.goto(fixture.url);
    await page.locator("#add").selectOption("motors");
    const inspector = page.locator('[data-panel="motors"]');
    const camera = page.locator('[data-panel="camera"]');
    const header = await inspector.locator(".panel-header").boundingBox(),
      target = await camera.boundingBox();
    await page.mouse.move(header.x + header.width / 2, header.y + 12);
    await page.mouse.down();
    await page.mouse.move(
      target.x + target.width - 4,
      target.y + target.height / 2,
      { steps: 12 },
    );
    await page.waitForFunction(
      () =>
        document.querySelector('[data-panel="camera"]').dataset.dock ===
        "right",
    );
    await page.mouse.up();
    const sameRow = async () => {
      const a = await inspector.boundingBox(),
        b = await camera.boundingBox();
      return a.x > b.x + b.width && Math.abs(a.y - b.y) < 2;
    };
    assert.ok(await sameRow());
    assert.ok(
      await inspector.evaluate((e) => {
        const image = e.querySelector(".mi-mini").getBoundingClientRect();
        return (
          image.bottom <=
            e.querySelector(".mi-scroll").getBoundingClientRect().bottom + 1 &&
          image.height >= 140
        );
      }),
      "the entire standing model fits the docked viewport",
    );
    assert.equal(await inspector.locator(".mi-mini:visible").count(), 1);
    const font = await inspector
      .locator(".mi-minitag")
      .first()
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    assert.ok(font >= 10, "rendered font: " + font);
    assert.equal(await inspector.locator(".mi-rowbtn:visible").count(), 22);
    await page.reload();
    await inspector.waitFor();
    assert.ok(await sameRow());
  } finally {
    await page.close();
  }
});
