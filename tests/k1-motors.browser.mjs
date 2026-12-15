import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser, openDemo } from "./browser-fixture.mjs";
const fixture = workspaceBrowser();
async function withPanel(viewport, fn) {
  const page = await fixture.browser.newPage({ viewport });
  try {
    await page.goto(fixture.url);
    await page.locator("#layouts").selectOption({ label: "Карта моторов K1" });
    await page.getByText("Параметры и пороги", { exact: true }).waitFor();
    await fn(page);
  } finally {
    await page.close();
  }
}
test("all 22 CAD drives are reachable independently by keyboard, offline means no readings", () =>
  withPanel({ width: 1240, height: 820 }, async (page) => {
    assert.equal(
      await page.locator(".mi-head, .mi-caption, .mi-origin").count(),
      0,
    );
    assert.equal(await page.locator(".mi-alarms").isVisible(), false);
    const calls = page.locator(".mi-call");
    assert.equal(await calls.count(), 22);
    assert.equal(
      await page.locator(".mi-map .mi-model-parts path").count(),
      22,
    );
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
      await page.locator(".mi-detail dl, .mi-call rect, .mi-rowbtn").count(),
      0,
    );
    assert.equal(await page.locator(".mi-minitag").count(), 0);
    assert.equal(await page.locator("[data-parameter]").count(), 0);
    await page.locator('.mi-map .mi-model-parts path[data-mi-id="19"]').click();
    assert.match(await page.locator(".mi-detail h3").innerText(), /19/);
  }));
test("the front SVG and 22 contours share one vector frame and all compact targets are keyboard-selectable", () =>
  withPanel({ width: 510, height: 700 }, async (page) => {
    const graphic = page.locator(".mi-mini");
    const markup = await graphic.locator("image").evaluate(async (el) => {
      const href = el.getAttribute("href");
      return (await fetch(href)).text();
    });
    assert.match(markup, /viewBox="0 0 1482 2236"/);
    assert.doesNotMatch(markup, /<image[\s>]/);
    assert.equal(
      await graphic.locator('[data-model-part="external"]').count(),
      2,
    );
    assert.equal(
      await graphic.locator('[data-model-part="estimated"]').count(),
      16,
    );
    assert.equal(
      await graphic.locator('[data-model-part="under-shell"]').count(),
      4,
    );
    for (let id = 0; id < 22; id++) {
      const shape = graphic.locator(
        'path[data-model-part][data-mi-id="' + id + '"]',
      );
      await shape.focus();
      await page.keyboard.press("Enter");
      assert.equal(await shape.getAttribute("aria-pressed"), "true");
      assert.equal(
        await shape.evaluate((e) => e === document.activeElement),
        true,
      );
    }
    await graphic
      .locator('[data-model-part="under-shell"][data-mi-id="14"]')
      .click();
    assert.match(
      await page.locator(".mi-compact-detail h3").innerText(),
      /#14/,
    );
  }));

test("checkbox settings persist; temperature alerts survive when temperature is unchecked", () =>
  withPanel({ width: 1280, height: 800 }, async (page) => {
    await openDemo(page);
    await page.locator(".mi-settings summary").click();
    await page.locator('[data-mi-pin="temperature"]').uncheck();
    assert.equal(await page.locator(".mi-call rect").count(), 0);
    await page.locator('[data-mi-pin="velocity"]').check();
    await page.locator('[name="warning"]').fill("42");
    await page.locator('[name="error"]').fill("45");
    await page.getByRole("button", { name: "Применить" }).click();
    assert.equal(await page.locator("[data-mi-note]").textContent(), "");
    assert.equal(await page.getByText(/Общие для 22 моторов/).count(), 0);
    const warn = page.locator('.mi-call[data-mi-id="3"]');
    const error = page.locator('.mi-call[data-mi-id="4"]');
    assert.equal(await warn.getAttribute("data-level"), "warning");
    assert.equal(await error.getAttribute("data-level"), "error");
    assert.ok(
      (
        await error.locator('[data-parameter="temperature"]').textContent()
      ).includes("45 °C"),
    );
    assert.match(
      await error.locator('[data-parameter="velocity"]').textContent(),
      /0.00/,
    );
    const fields = await page
      .locator("[data-mi-pin]")
      .evaluateAll((es) => es.map((e) => e.dataset.miPin));
    assert.equal(await page.locator(".mi select").count(), 0);
    assert.deepEqual(fields, [
      "temperature",
      "position",
      "velocity",
      "modeRaw",
      "rawTemperature",
    ]);
    const big = await page
      .locator('.mi-call[data-mi-id="1"] .mi-reading')
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    const normal = await error
      .locator(".mi-reading")
      .first()
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    assert.ok(big > normal + 4);
    assert.ok(await page.locator(".mi-alarms").isVisible());
    await page.locator('[data-alert="4"]').click();
    assert.match(await page.locator(".mi-detail h3").innerText(), /04/);
    await page.locator('[data-mi-pin="position"]').check();
    assert.equal(
      await page.locator('.mi-call [data-parameter="position"]').count(),
      18,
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
    assert.equal(
      await page.locator('[data-mi-pin="velocity"]').isChecked(),
      true,
    );
    assert.equal(
      await page.locator('[data-mi-pin="temperature"]').isChecked(),
      false,
    );
    assert.equal(await page.locator('[name="error"]').inputValue(), "45");
    assert.equal(
      await page.locator('.mi-call [data-parameter="position"]').count(),
      0,
    );
    assert.equal(await page.locator("[data-alert]").count(), 0);
    assert.equal(await page.locator(".mi-alarms").isVisible(), false);
  }));
test("module can be added and closed without changing the preset; narrow rail does not overflow", () =>
  withPanel({ width: 490, height: 580 }, async (page) => {
    const graphic = page.locator(".mi-mini");
    await openDemo(page);
    await page.locator(".mi-settings summary").click();
    assert.equal(
      await page.locator(".mi-options details, .mi-options summary").count(),
      0,
    );
    for (const item of await page
      .locator(".mi-options input, .mi-limits button")
      .all())
      assert.ok(await item.isVisible());
    const over = await page
      .locator(".mi")
      .evaluate((e) => e.scrollWidth - e.clientWidth);
    assert.ok(over <= 1, "module overflow " + over);
    assert.ok((await graphic.boundingBox()).height >= 140);
    assert.equal(await page.locator(".mi-minitag:visible").count(), 18);
    assert.equal(await page.locator(".mi-rowbtn:visible").count(), 18);
    assert.equal(await page.locator('.mi-rowbtn[data-mi-id="14"]').count(), 0);
    assert.equal(await page.locator('.mi-minitag[data-mi-id="14"]').count(), 0);
    const tag = page.locator('.mi-minitag[data-mi-id="0"]');
    for (const t of await page.locator(".mi-minitag:visible").all())
      assert.match(await t.textContent(), /^\d+ °C$/);
    await page.locator('[data-mi-pin="temperature"]').uncheck();
    await page.locator('[data-mi-pin="velocity"]').check();
    assert.match(await tag.textContent(), /^\d+ °C$/);
    await page.locator('[data-mi-pin="velocity"]').uncheck();
    await page.locator('[data-mi-pin="temperature"]').check();
    await tag.focus();
    await page.keyboard.press("Enter");
    assert.equal(await tag.evaluate((e) => e === document.activeElement), true);
    assert.equal(await page.locator(".mi-compact-detail dl").count(), 1);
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
    assert.ok(
      labelScale >= 10,
      "actual rendered temperature font: " + labelScale,
    );
    await page.locator('[data-panel="motors"] .close').click();
    assert.equal(await page.locator('[data-panel="motors"]').count(), 0);
    await page.locator("#add").selectOption("motors");
    await graphic.waitFor();
  }));

test("docking next to Camera keeps readable temperatures and restores the panel after reload", async () => {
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
      target.x + target.width - 18,
      target.y + target.height / 2,
      { steps: 12 },
    );
    await page.waitForFunction(
      () =>
        document.querySelector('[data-panel="camera"]').dataset.dock ===
        "right",
    );
    await page.mouse.up();
    // Geometry assertions should observe the settled dock, not a FLIP frame.
    await page.waitForFunction(
      () => !document.querySelector("#dock [data-dock-animating]"),
    );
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
    assert.equal(await inspector.locator(".mi-minitag:visible").count(), 0);
    assert.equal(await inspector.locator(".mi-rowbtn:visible").count(), 0);
    await openDemo(page);
    await inspector.locator(".mi-minitag").first().waitFor();
    const font = await inspector
      .locator(".mi-minitag")
      .first()
      .evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
    assert.ok(font >= 10, "rendered font: " + font);
    assert.equal(await inspector.locator(".mi-minitag:visible").count(), 18);
    await inspector.evaluate((e) => {
      e.style.width = "338px";
      e.style.height = "328px";
    });
    await page.waitForFunction(() => {
      const root = document.querySelector('[data-panel="motors"]');
      const image = root.querySelector(".mi-mini").getBoundingClientRect();
      return (
        root.clientWidth <= 338 &&
        image.height >= 130 &&
        image.bottom <=
          root.querySelector(".mi-scroll").getBoundingClientRect().bottom + 1
      );
    });

    assert.ok(
      await inspector.locator(".mi-mini-frame").evaluate((frame) => {
        const area = frame.getBoundingClientRect();
        const tags = [...frame.querySelectorAll(".mi-minitag")].map((tag) =>
          tag.getBoundingClientRect(),
        );
        return tags.every(
          (a, i) =>
            a.left >= area.left &&
            a.right <= area.right &&
            tags
              .slice(i + 1)
              .every(
                (b) =>
                  a.right <= b.left ||
                  b.right <= a.left ||
                  a.bottom <= b.top ||
                  b.bottom <= a.top,
              ),
        );
      }),
      "temperature labels stay in the map and never overlap at minimum size",
    );
    await page.reload();
    await inspector.waitFor();
    assert.ok(await sameRow());
  } finally {
    await page.close();
  }
});

test("live raw readings never trigger Celsius thresholds and inactive limits are explained", () =>
  withPanel({ width: 480, height: 520 }, async (page) => {
    await page.evaluate(async () => {
      const { bindMotors } = await import("/src/motors/panel.ts");
      const old = document.querySelector(".mi");
      const root = old.cloneNode(false);
      old.replaceWith(root);
      const update = bindMotors(root, false, null);
      window.sendMotor = (raw, celsius) =>
        update({
          connection: { status: "connected" },
          joints: {
            status: "available",
            sample: { value: [{ index: 0, motorTemperatureRaw: raw }] },
          },
          temperatures:
            celsius === undefined
              ? {
                  status: "unavailable",
                  reason: "temperature_mapping_unverified",
                }
              : {
                  status: "available",
                  sample: { value: [{ index: 0, celsius }] },
                },
        });
      window.disconnectMotor = () => update(null);
    });
    const note = page.locator(".mi-temperature-note");
    assert.equal(await note.isVisible(), false);
    // Connection changed, even though no measurement has changed yet.
    await page.evaluate(() => window.sendMotor());
    assert.equal(await note.isVisible(), true);
    assert.match(await note.innerText(), /°C.*Пороги не действуют/s);
    await page.evaluate(() => window.sendMotor(99));
    assert.equal(await page.locator("[data-alert], .mi-minitag").count(), 0);
    await page.locator(".mi-settings summary").click();
    await page.locator('[data-mi-pin="rawTemperature"]').check();
    const reading = page.locator(
      '.mi-rowbtn [data-parameter="rawTemperature"]',
    );
    assert.equal(await reading.textContent(), "raw T 99");
    assert.equal(await note.isVisible(), true);
    assert.ok(await note.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
    await page.locator('[data-panel="motors"]').evaluate((card) => {
      card.style.width = "338px";
      card.style.height = "328px";
    });
    const mini = await page.locator(".mi-mini").boundingBox();
    const scroll = await page.locator(".mi-scroll").boundingBox();
    assert.ok(
      mini.y + mini.height <= scroll.y + scroll.height + 1,
      "the notice must not clip the map",
    );
    await page.evaluate(() => window.sendMotor(99, 82));
    assert.equal(await note.isVisible(), false);
    assert.equal(await page.locator("[data-alert]").count(), 1);
    await page.evaluate(() => window.sendMotor(99));
    assert.equal(await note.isVisible(), true);
    assert.equal(await page.locator("[data-alert]").count(), 0);
    await page.evaluate(() => window.disconnectMotor());
    assert.equal(await note.isVisible(), false);
  }));

test("only measured detail fields render, and a valid zero is large in a single-value card", () =>
  withPanel({ width: 1200, height: 820 }, async (page) => {
    await page.evaluate(async () => {
      const { bindMotors } = await import("/src/motors/panel.ts");
      const source = {
        connection: { status: "connected" },
        joints: { status: "unavailable" },
        temperatures: {
          status: "available",
          sample: { receivedAtMs: 0, value: [{ index: 0, celsius: 0 }] },
        },
      };
      const old = document.querySelector(".mi");
      const root = old.cloneNode(false);
      old.replaceWith(root);
      bindMotors(root, false, source);
    });
    assert.equal(await page.locator(".mi-call rect").count(), 1);
    assert.equal(await page.locator(".mi-call [data-parameter]").count(), 1);
    assert.match(
      await page.locator(".mi-call [data-parameter]").textContent(),
      /0 °C/,
    );
    assert.equal(
      await page.locator('.mi-detail dl[data-count="1"] dd').textContent(),
      "0 °C",
    );
    assert.ok(
      (await page
        .locator(".mi-detail dd")
        .evaluate((e) => parseFloat(getComputedStyle(e).fontSize))) >= 16,
    );
    assert.equal(await page.locator(".mi-rowbtn").count(), 1);
    assert.deepEqual(await page.locator(".mi-minitag").allTextContents(), [
      "0 °C",
    ]);
    await page.locator(".mi-settings summary").click();
    await page.locator('[data-mi-pin="temperature"]').uncheck();
    await page.locator('[data-mi-pin="velocity"]').check();
    assert.equal(await page.locator(".mi-call rect, .mi-rowbtn").count(), 0);
    assert.equal(
      await page.locator(".mi-map .mi-model-parts path").count(),
      22,
    );
  }));

test("retired mode and pins are migrated in storage without losing thresholds or other pins", () =>
  withPanel({ width: 1100, height: 720 }, async (page) => {
    await page.evaluate(() =>
      localStorage.setItem(
        "pacmahs.motor-inspector.v1",
        JSON.stringify({
          version: 1,
          mode: "current",
          pins: ["torque", "position", "current"],
          warning: 56,
          error: 71,
        }),
      ),
    );
    await page.reload();
    await page.getByText("Параметры и пороги", { exact: true }).waitFor();
    assert.ok(await page.locator('[data-mi-pin="temperature"]').isChecked());
    assert.deepEqual(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("pacmahs.motor-inspector.v1")),
      ),
      {
        version: 2,
        pins: ["temperature", "position"],
        warning: 56,
        error: 71,
      },
    );
  }));

test("shoulder covers retain the orange SVG fill and use one outline for selection and heat", () =>
  withPanel({ width: 1240, height: 820 }, async (page) => {
    await openDemo(page);
    const map = page.locator(".mi-map");
    const attrs = await map.locator("image").evaluate(async (el) => {
      const text = await (await fetch(el.getAttribute("href"))).text();
      return ["Left", "Right"].map((side) => {
        const path = new DOMParser()
          .parseFromString(text, "image/svg+xml")
          .getElementById("part-" + side + "_Arm_2_accent");
        return [path.getAttribute("fill"), path.getAttribute("stroke")];
      });
    });
    assert.deepEqual(attrs, [
      ["#f46c20", "none"],
      ["#f46c20", "none"],
    ]);
    const shoulder = map.locator(
      '[data-model-part="external"][data-mi-id="3"]',
    );
    const paint = () =>
      shoulder.evaluate((el) => {
        const { fillOpacity, stroke } = getComputedStyle(el);
        return [fillOpacity, stroke];
      });
    assert.deepEqual(await paint(), ["0", "rgb(27, 34, 48)"]);
    await shoulder.click();
    assert.match(await page.locator(".mi-detail h3").innerText(), /#03/);
    assert.deepEqual(await paint(), ["0", "rgb(255, 255, 255)"]);
    await page.locator(".mi-settings summary").click();
    await page.locator('[name="warning"]').fill("42");
    await page.locator('[name="error"]').fill("45");
    await page.getByRole("button", { name: "Применить" }).click();
    await page.locator(".mi-settings summary").click();
    assert.equal(await page.locator(".mi-alarms").isVisible(), true);
    assert.deepEqual(await paint(), ["0", "rgb(255, 208, 119)"]);
  }));
