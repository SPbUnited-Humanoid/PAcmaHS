import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const sizes = [
  { width: 1440, height: 900, wide: true },
  { width: 1100, height: 690, wide: true },
  // Well above the switch, even with an always-visible vertical scrollbar.
  { width: 970, height: 610, wide: true },
  { width: 800, height: 600, wide: false },
  { width: 640, height: 560, wide: false },
  { width: 480, height: 520, wide: false },
];

const fixture = workspaceBrowser();

async function geometry(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("#canvas");
    const dock = document.querySelector("#dock");
    const pane = [...dock.querySelectorAll("article")].map((p) => ({
      id: p.dataset.panel,
      box: p.getBoundingClientRect().toJSON(),
      titleWidth: p.querySelector("strong").clientWidth,
    }));
    return {
      canvas: canvas.getBoundingClientRect().toJSON(),
      scrollWidth: canvas.scrollWidth,
      clientWidth: canvas.clientWidth,
      dock: dock.getBoundingClientRect().toJSON(),
      panel: pane,
    };
  });
}

function assertGeometry(result, size) {
  assert.equal(result.panel.length, 6);
  assert(
    result.scrollWidth - result.clientWidth <= 1,
    `Studio preset at ${size.width}×${size.height} has ${result.scrollWidth - result.clientWidth}px horizontal overflow (scroll width ${result.scrollWidth}px; viewport ${result.clientWidth}px; expected at most 1px).`,
  );
  assert(
    Math.abs(result.dock.right - result.canvas.right) < 26,
    "layout fills width without a blank strip",
  );
  for (const p of result.panel) {
    assert(
      p.box.left >= result.dock.left && p.box.right <= result.dock.right + 1,
      p.id,
    );
    assert(
      p.box.width >= 200 && p.box.height >= 140 && p.titleWidth >= 100,
      p.id,
    );
  }
  const get = (id) => result.panel.find((p) => p.id === id).box;
  if (size.wide) {
    assert(
      get("joints").right < get("camera").left,
      "desktop places status left of camera",
    );
    assert(
      get("motion").right < get("head").left,
      "desktop places controls side by side",
    );
  } else {
    assert(
      get("joints").bottom < get("camera").top,
      "compact layout stacks status above camera",
    );
    for (const p of result.panel)
      assert(
        Math.abs(p.box.left - result.dock.left) < 2 &&
          Math.abs(p.box.right - result.dock.right) < 2,
        p.id + " should fill the compact grid",
      );
  }
}

for (const size of sizes) {
  test("Studio preset at " + size.width + "×" + size.height, async () => {
    const page = await fixture.browser.newPage({ viewport: size });
    try {
      await page.goto(fixture.url);
      await page.waitForFunction(
        () => document.querySelectorAll("article").length === 6,
      );
      if (process.env.PACMAHS_LAYOUT_SHOTS)
        await page.screenshot({
          path:
            process.env.PACMAHS_LAYOUT_SHOTS + "/layout-" + size.width + ".png",
        });
      assertGeometry(await geometry(page), size);
      const shell = await page.locator(".shell").boundingBox();
      const footer = await page.locator("footer").boundingBox();
      assert.equal(shell.y, 0, "workspace starts at the top of the webview");
      assert.equal(footer.y + footer.height, size.height);
    } finally {
      await page.close();
    }
  });
}

test("resizing narrow and back restores the original grid", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  try {
    await page.goto(fixture.url);
    await page.waitForFunction(
      () => document.querySelectorAll("article").length === 6,
    );
    await page.setViewportSize(sizes[3]);
    await page.waitForFunction(
      () => document.querySelector("#dock").dataset.compact === "true",
    );
    assertGeometry(await geometry(page), sizes[3]);
    await page.setViewportSize(sizes[0]);
    await page.waitForFunction(
      () => document.querySelector("#dock").dataset.compact === "false",
    );
    assertGeometry(await geometry(page), sizes[0]);
  } finally {
    await page.close();
  }
});

test("every nested split fills its track during continuous window resizing", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  const errors = [];
  try {
    await page.goto(fixture.url);
    await page.waitForFunction(
      () => document.querySelectorAll("article").length === 6,
    );
    for (const [width, height] of [
      [1440, 900],
      [1280, 600],
      [1100, 690],
      [1000, 720],
      [960, 820],
      [940, 610],
      [930, 610],
      [924, 680],
      [920, 680],
      [900, 680],
      [800, 600],
      [640, 560],
      [480, 520],
      [930, 610],
      [1440, 900],
    ]) {
      await page.setViewportSize({ width, height });
      const whitespace = await page.evaluate(async () => {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        return Array.from(document.querySelectorAll("#dock .split"))
          .map((split) => {
            const row = split.classList.contains("row");
            const boundary = row ? "right" : "bottom";
            const space =
              split.getBoundingClientRect()[boundary] -
              split.lastElementChild.getBoundingClientRect()[boundary];
            return { axis: row ? "row" : "column", space };
          })
          .filter(({ space }) => Math.abs(space) > 1);
      });
      for (const { axis, space } of whitespace)
        errors.push(width + "×" + height + " " + axis + ": " + space + "px");
    }
    assert.deepEqual(errors, [], "split tracks must fill the available space");
  } finally {
    await page.close();
  }
});

test("dragging a panel by its header previews and persists the new placement", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  try {
    await page.goto(fixture.url);
    const battery = page.locator('[data-panel="battery"]');
    const camera = page.locator('[data-panel="camera"]');
    const header = await battery.locator(".panel-header").boundingBox();
    const target = await camera.boundingBox();
    assert(header && target);
    await page.mouse.move(header.x + header.width / 2, header.y + 12);
    await page.mouse.down();
    await page.mouse.move(
      target.x + target.width - 18,
      target.y + target.height / 2,
      {
        steps: 12,
      },
    );
    await page.waitForFunction(
      () =>
        document.querySelector('[data-panel="camera"]').dataset.dock ===
        "right",
      undefined,
      { timeout: 2000 },
    );
    assert.equal(await page.locator(".panel-drag-preview").count(), 1);
    const slot = page.locator('[data-dock-slot="battery"]');
    await slot.waitFor({ timeout: 2000 });
    const planned = await slot.boundingBox();
    assert(planned && planned.width > 0 && planned.height > 0);
    const landing = await slot.locator("span").textContent();
    await page.waitForFunction(
      () =>
        !document.querySelector('[data-panel="camera"]').getAnimations().length,
    );
    const hovered = await camera.boundingBox();
    assert(hovered && hovered.width < target.width);
    assert.equal(
      await page.evaluate(() =>
        localStorage.getItem("pacmahs.workspace.layouts"),
      ),
      null,
    );
    await page.mouse.up();
    await settledDock(page);
    checkLanding(await battery.boundingBox(), landing);
    assert.equal(await page.locator(".panel-drag-preview").count(), 0);
    // Saving is synchronous: a reload during the landing animation keeps the move.
    await page.reload();
    const moved = await battery.boundingBox();
    const next = await camera.boundingBox();
    assert(moved && next && moved.x > next.x + next.width);
    assert.equal(await page.locator("#dock article").count(), 6);
  } finally {
    await page.close();
  }
});

for (const viewport of [sizes[0], sizes[3]]) {
  test(`the dragged panel follows the pointer without selecting text at ${viewport.width}px`, async () => {
    const page = await fixture.browser.newPage({ viewport });
    try {
      await page.goto(fixture.url);
      const source = page.locator('#dock [data-panel="joints"]');
      const header = source.locator(".panel-header strong");
      // The status table is real selectable content, unlike the removed sidebar hint.
      const content = source.locator("tbody td").first();
      const userSelect = () =>
        content.evaluate((node) => getComputedStyle(node).userSelect);
      const initialSelection = await userSelect();
      assert.notEqual(initialSelection, "none");
      await header.scrollIntoViewIfNeeded();
      const bounds = await header.boundingBox();
      const original = await source.boundingBox();
      assert(bounds && original);
      const start = { x: bounds.x + 12, y: bounds.y + bounds.height / 2 };
      const ghost = page.locator(".panel-drag-preview");
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + 3, start.y);
      assert.equal(await ghost.count(), 0, "a click is not a drag");
      await page.mouse.move(start.x + 19, start.y + 13, { steps: 4 });
      assert.equal(
        await ghost.count(),
        1,
        "show the panel above its original slot",
      );
      const first = await ghost.boundingBox();
      assert(first);
      await settledDock(page);
      const inset = await source.boundingBox();
      if (viewport.wide) {
        assert(inset.x > original.x && inset.width < original.width);
        await checkGuideClearance(page);
      } else {
        assert.deepEqual(inset, original);
        assert.equal(await page.locator(".dock-outer-layer").count(), 0);
      }
      assert.equal(await ghost.innerText(), await source.innerText());
      assert.equal(await ghost.getAttribute("inert"), "");
      assert.equal(await ghost.getAttribute("aria-hidden"), "true");
      assert.equal(await page.locator("[data-dock]").count(), 0);
      assert.equal(
        await ghost.evaluate((node) => getComputedStyle(node).pointerEvents),
        "none",
      );
      await page.mouse.move(start.x + 33, start.y + 20, { steps: 3 });
      const next = await ghost.boundingBox();
      assert(next);
      assert.equal(next.x - first.x, 14);
      assert.equal(next.y - first.y, 7);
      assert.equal(await page.evaluate(() => getSelection().toString()), "");
      assert.equal(await userSelect(), "none");
      await page.keyboard.press("Escape");
      assert.equal(await ghost.count(), 0);
      assert.equal(await userSelect(), initialSelection);
      await page.mouse.up();
      await settledDock(page);
      assert.deepEqual(await source.boundingBox(), original);
    } finally {
      await page.close();
    }
  });
}

test("hovering a status row highlights only that row", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  try {
    await page.goto(fixture.url);
    const rows = page.locator('[data-panel="joints"] tbody tr');
    const initial = await rows
      .first()
      .evaluate((row) => getComputedStyle(row).backgroundColor);
    const neighbor = await rows
      .nth(1)
      .evaluate((row) => getComputedStyle(row).backgroundColor);
    await rows.first().hover();
    assert.notEqual(
      await rows
        .first()
        .evaluate((row) => getComputedStyle(row).backgroundColor),
      initial,
    );
    assert.equal(
      await rows
        .nth(1)
        .evaluate((row) => getComputedStyle(row).backgroundColor),
      neighbor,
    );
  } finally {
    await page.close();
  }
});

test("releasing a dragged panel outside the dock leaves the layout unchanged", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  try {
    await page.goto(fixture.url);
    const dock = page.locator("#dock");
    const header = await dock
      .locator('[data-panel="battery"] .panel-header')
      .boundingBox();
    assert(header);
    const initial = await geometry(page);
    await page.mouse.move(header.x + header.width / 2, header.y + 12);
    await page.mouse.down();
    await page.mouse.move(50, 20, { steps: 10 });
    assert.equal(await dock.getAttribute("data-dragging"), "true");
    const ghost = page.locator(".panel-drag-preview");
    assert.equal(await ghost.count(), 1);
    assert.equal(await page.locator("[data-dock]").count(), 0);
    await page.mouse.up();
    assert.equal(await ghost.count(), 0);
    assert.equal(await dock.getAttribute("data-dragging"), null);
    await page.waitForFunction(
      () => !document.querySelector("#dock [data-dock-animating]"),
    );
    assert.deepEqual(await geometry(page), initial);
  } finally {
    await page.close();
  }
});

test("Escape cancels a docking preview without committing on subsequent release", async () => {
  const page = await fixture.browser.newPage({ viewport: sizes[0] });
  try {
    await page.goto(fixture.url);
    await page.locator("#dock article").first().waitFor();
    const before = await geometry(page);
    const head = await page
      .locator('[data-panel="battery"] .panel-header')
      .boundingBox();
    const target = await page.locator('[data-panel="camera"]').boundingBox();
    await page.mouse.move(head.x + head.width / 2, head.y + 12);
    await page.mouse.down();
    await page.mouse.move(
      target.x + target.width - 18,
      target.y + target.height / 2,
      { steps: 10 },
    );
    assert.equal(
      await page.locator("#dock").getAttribute("data-dragging"),
      "true",
    );
    await page.keyboard.press("Escape");
    assert.equal(
      await page.locator("#dock").getAttribute("data-dragging"),
      null,
    );
    await page.mouse.up();
    await page.waitForFunction(
      () => !document.querySelector("#dock [data-dock-animating]"),
    );
    assert.deepEqual(await geometry(page), before);
    assert.equal(
      await page.evaluate(() =>
        localStorage.getItem("pacmahs.workspace.layouts"),
      ),
      null,
    );
  } finally {
    await page.close();
  }
});

test("unrelated layout and tab changes preserve mounted panels, inner scroll and keyboard focus", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 1250, height: 840 },
  });
  try {
    await page.goto(fixture.url);
    const list = page.locator('[data-panel="joints"] .table-scroll');
    const before = await list.evaluate((el) => {
      el.scrollTop = 75;
      return el.scrollTop;
    });
    assert(before > 0);
    const ref = await page
      .locator('[data-controller="motion"] select')
      .elementHandle();
    await page.locator('[data-panel="head"] button.close').click();
    assert.equal(await list.evaluate((el) => el.scrollTop), before);
    await page.locator('[data-status="Sensors"]').click();
    assert(await ref.evaluate((el) => el.isConnected));
    await page.locator('[data-controller="motion"] select').focus();
    await page.setViewportSize({ width: 580, height: 680 });
    await page.waitForFunction(
      () => document.querySelector("#dock").dataset.compact === "true",
    );
    assert(await ref.evaluate((el) => el === document.activeElement));
  } finally {
    await page.close();
  }
});

test("the native minimum supports the full toolbar and a scrollable default dashboard", async () => {
  const { app } = JSON.parse(
    readFileSync(
      new URL("../src-tauri/tauri.conf.json", import.meta.url),
      "utf8",
    ),
  );
  const { minWidth: width, minHeight: height } = app.windows[0];
  assert.deepEqual({ width, height }, { width: 480, height: 520 });
  const page = await fixture.browser.newPage({ viewport: { width, height } });
  try {
    await page.goto(fixture.url);
    // Reproduce the wider font metrics seen in Ubuntu WebKit.
    await page.addStyleTag({
      content:
        ':root { font-family: "DejaVu Sans", sans-serif; } .tabs button { letter-spacing: 0.06em; } .canvas::-webkit-scrollbar { width: 17px; }',
    });
    await page.locator("#dock article").first().waitFor();
    await page.locator("#save").click();
    await page
      .locator("#name")
      .fill("Длинное имя рабочей раскладки даже в узком окне");
    await page.locator("#save-dialog .primary").click();
    const geometry = await page.evaluate(() => {
      const area = document.querySelector("#canvas"),
        toolbar = document.querySelector(".toolbar");
      const visible = [
        ...toolbar.querySelectorAll("button, select, summary"),
      ].filter(
        (el) => el.offsetWidth > 0 && !el.closest("details:not([open]) div"),
      );
      return {
        height: area.clientHeight,
        overflow: area.scrollWidth - area.clientWidth,
        scroll: area.scrollHeight > area.clientHeight,
        buttons: visible.map((el) => {
          const b = el.getBoundingClientRect();
          return {
            id: el.id || el.tagName,
            left: b.left,
            right: b.right,
            top: b.top,
            bottom: b.bottom,
            fits:
              b.left >= 0 &&
              b.right <= innerWidth + 1 &&
              b.top >= 0 &&
              b.bottom < innerHeight,
          };
        }),
      };
    });
    assert(geometry.height >= 140);
    assert(
      geometry.overflow <= 1,
      `Native minimum ${width}×${height}: dashboard overflows horizontally by ${geometry.overflow}px after saving a long layout name (expected at most 1px).`,
    );
    assert(geometry.scroll);
    assert.deepEqual(
      geometry.buttons.filter((b) => !b.fits),
      [],
    );
  } finally {
    await page.close();
  }
});

test("compact preview keeps full width and commits its projected order without motion", async () => {
  const page = await fixture.browser.newPage({
    viewport: sizes[3],
    reducedMotion: "reduce",
  });
  try {
    await page.goto(fixture.url);
    const camera = page.locator('#dock [data-panel="camera"]');
    const card = page.locator('#dock [data-panel="motion"]');
    const header = card.locator(".panel-header");
    await header.scrollIntoViewIfNeeded();
    const [target, start, before] = await Promise.all([
      camera.boundingBox(),
      header.boundingBox(),
      card.boundingBox(),
    ]);
    assert(target && start && before);
    await page.mouse.move(start.x + start.width / 2, start.y + 12);
    await page.mouse.down();
    const view = await page.locator("#canvas").boundingBox();
    assert(view);
    // Scroll as part of the gesture, then hit the visible top rail on Camera.
    await page.locator("#canvas").evaluate((el) => {
      el.scrollTop = 90;
    });
    const cam = await camera.boundingBox();
    assert(cam && cam.y + 10 > view.y);
    await page.mouse.move(cam.x + cam.width * 0.5, cam.y + 10);
    const slot = page.locator('[data-dock-slot="motion"]');
    await slot.waitFor({ timeout: 2500 });
    const planned = await slot.boundingBox({ timeout: 2000 });
    assert(planned);
    assert.equal(planned.width, before.width);
    assert.equal(await page.locator("[data-dock-animating]").count(), 0);
    await page.mouse.up();
    assert.deepEqual(await card.boundingBox(), planned);
    assert.equal(await page.locator(".panel-dock-landing").count(), 0);
    assert.deepEqual(
      await page
        .locator("#dock [data-panel]")
        .evaluateAll((panes) => panes.map((p) => p.dataset.panel)),
      ["joints", "motion", "camera", "head", "battery", "temperatures"],
    );
  } finally {
    await page.close();
  }
});

test("docking preserves a moved table and split resizing uses the new pane", async () => {
  const page = await fixture.browser.newPage({
    // A compact theme can fit the entire table at 900px height.
    viewport: { width: 1440, height: 740 },
    reducedMotion: "reduce",
  });
  try {
    await page.goto(fixture.url);
    const joints = page.locator('#dock [data-panel="joints"]');
    const scroll = joints.locator(".table-scroll");
    const startScroll = await scroll.evaluate((el) => {
      el.scrollTop = 80;
      return el.scrollTop;
    });
    assert(startScroll > 0);
    const origin = await joints.locator(".panel-header").boundingBox();
    assert(origin);
    await page.mouse.move(origin.x + origin.width / 2, origin.y + 12);
    await page.mouse.down();
    await page.mouse.move(origin.x + origin.width / 2 + 8, origin.y + 12);
    const camera = await page.locator('[data-panel="camera"]').boundingBox();
    assert(camera);
    await page.mouse.move(camera.x + 5, camera.y + camera.height / 2);
    const slot = page.locator('[data-dock-slot="joints"]');
    await slot.waitFor({ timeout: 2500 });
    await page.mouse.up();
    assert.equal(await scroll.evaluate((el) => el.scrollTop), startScroll);

    const pane = await joints.boundingBox();
    const gutter = await page
      .locator('[data-panel="joints"] + .gutter')
      .boundingBox();
    assert(pane && gutter);
    await page.mouse.move(gutter.x + gutter.width / 2, gutter.y + 60);
    await page.mouse.down();
    await page.mouse.move(gutter.x + gutter.width / 2 + 35, gutter.y + 60, {
      steps: 4,
    });
    await page.mouse.up();
    const resized = await joints.boundingBox();
    assert(
      resized && Math.abs(resized.width - pane.width - 35) <= 1,
      "the divider starts from the actual committed pane width",
    );
  } finally {
    await page.close();
  }
});

test("uses visible focus rails without reordering other panels", async () => {
  const page = await fixture.browser.newPage({
    viewport: sizes[0],
    reducedMotion: "reduce",
  });
  try {
    await page.goto(fixture.url);
    const status = page.locator('[data-panel="joints"]');
    const order = () =>
      page
        .locator("#dock [data-panel]:not([data-panel=joints])")
        .evaluateAll((panels) => panels.map((p) => p.dataset.panel));
    const originalOrder = await order();
    const motion = page.locator('[data-panel="motion"]');
    const head = page.locator('[data-panel="head"]');
    const start = await status.locator(".panel-header").boundingBox();
    assert(start);
    await page.mouse.move(start.x + start.width * 0.45, start.y + 12);
    await page.mouse.down();
    await page.mouse.move(start.x + start.width * 0.45 + 8, start.y + 12);
    const insetMotion = await motion.boundingBox();
    assert(insetMotion);
    await page.mouse.move(
      insetMotion.x + 5,
      insetMotion.y + insetMotion.height * 0.5,
    );
    const slot = page.locator('[data-dock-slot="joints"]');
    await slot.waitFor({ timeout: 2000 });
    assert.equal(await motion.getAttribute("data-dock"), "left");
    assert.deepEqual(await order(), originalOrder);

    const visibleMotion = await motion.boundingBox();
    assert(visibleMotion);
    const y = visibleMotion.y + visibleMotion.height * 0.5;
    const planBefore = await slot.boundingBox();
    // Travel inside the currently visible pane without crossing into a rail.
    await page.mouse.move(visibleMotion.x + visibleMotion.width * 0.35, y);
    await page.mouse.move(visibleMotion.x + visibleMotion.width * 0.62, y, {
      steps: 4,
    });
    assert.deepEqual(await slot.boundingBox({ timeout: 1000 }), planBefore);
    assert.equal(await motion.getAttribute("data-dock"), "left");

    const rail = page.locator(".dock-rail[data-for=motion][data-side=left]");
    const left = await rail.boundingBox();
    assert(left);
    await page.mouse.move(
      left.x + left.width * 0.4,
      left.y + left.height * 0.6,
    );
    await page.waitForFunction(
      () =>
        !!document.querySelector(
          ".dock-rail[data-for=motion][data-side=left][data-under-pointer]",
        ),
    );
    assert.equal(
      await rail.evaluate((e) =>
        Number(getComputedStyle(e, "::before").opacity),
      ),
      0.25,
    );
    const distant = await page
      .locator(".dock-rail")
      .evaluateAll((nodes) =>
        Math.min(
          ...nodes.map((e) => Number(getComputedStyle(e, "::before").opacity)),
        ),
      );
    assert(distant < 0.03, "distant guides remain faint");

    const visibleHead = await head.boundingBox();
    assert(visibleHead);
    await page.mouse.move(
      visibleHead.x + 9,
      visibleHead.y + visibleHead.height * 0.5,
    );
    assert.equal(await head.getAttribute("data-dock"), "left");
    const plan = await slot.boundingBox();
    assert(plan);
    await page.mouse.move(
      plan.x + plan.width * 0.5,
      plan.y + plan.height * 0.5,
    );
    assert.deepEqual(await slot.boundingBox(), plan);
    const landing = await slot.locator("span").textContent();
    await page.mouse.up();
    checkLanding(await status.boundingBox(), landing);
    assert.deepEqual(await order(), originalOrder);
    assert.equal(await page.locator(".dock-rail").count(), 0);
  } finally {
    await page.close();
  }
});

for (const edge of ["right", "left", "top", "bottom"]) {
  test(
    "docks to the full workspace " +
      edge +
      " edge without reordering the three rows",
    async () => {
      const page = await fixture.browser.newPage({
        viewport: { width: 1440, height: 1040 },
        reducedMotion: "reduce",
      });
      try {
        await page.goto(fixture.url);
        const panel = (id) => ({ kind: "panel", id });
        const split = (axis, ratio, a, b) => ({
          kind: "split",
          axis,
          ratio,
          a,
          b,
        });
        const active = split(
          "column",
          0.35,
          edge === "top"
            ? split("row", 0.6, panel("camera"), panel("battery"))
            : panel("camera"),
          split(
            "column",
            0.5,
            panel("joints"),
            split("row", 0.55, panel("head"), panel("motion")),
          ),
        );
        await page.evaluate(
          (active) =>
            localStorage.setItem(
              "pacmahs.workspace.layouts",
              JSON.stringify({ version: 1, active, saved: [] }),
            ),
          active,
        );
        await page.reload();

        const dock = page.locator("#dock");
        const source = dock.locator("[data-panel=motion]");
        const grip = await source.locator(".panel-header").boundingBox();
        const workspace = await dock.boundingBox();
        assert(grip && workspace);
        const x = grip.x + grip.width * 0.4,
          y = grip.y + 12;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 8, y);
        const edgeGuide = page.locator(
          '.dock-outer-layer .dock-rail[data-side="' + edge + '"]',
        );
        await edgeGuide.waitFor({ timeout: 1750 });
        await checkGuideClearance(page);
        if (edge !== "top")
          assert.equal(
            await page.locator('.dock-outer-layer [data-side="top"]').count(),
            0,
            "Camera already covers the top edge",
          );
        const r = await edgeGuide.boundingBox();
        assert(r);
        await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
        const slot = page.locator(
          "[data-dock-slot=motion][data-target=workspace]",
        );
        await slot.waitFor({ timeout: 2500 });
        const planned = await slot.boundingBox();
        const landing = await slot.locator("span").textContent();
        const bounds = await page.locator("#dock > .split").boundingBox();
        assert(planned && bounds);
        await checkGuideClearance(page);
        const near = (a, b) =>
          assert(Math.abs(a - b) <= 1, a + " not near " + b);
        if (edge === "right" || edge === "left") {
          near(planned.height, bounds.height);
          near(planned.y, bounds.y);
          near(
            edge === "right" ? planned.x + planned.width : planned.x,
            edge === "right" ? bounds.x + bounds.width : bounds.x,
          );
        } else {
          near(planned.width, bounds.width);
          near(planned.x, bounds.x);
          near(
            edge === "bottom" ? planned.y + planned.height : planned.y,
            edge === "bottom" ? bounds.y + bounds.height : bounds.y,
          );
        }
        const rows = await Promise.all(
          ["camera", "joints", "head"].map((id) =>
            dock.locator("[data-panel=" + id + "]").boundingBox(),
          ),
        );
        assert(rows[0].y < rows[1].y && rows[1].y < rows[2].y);
        assert.equal(rows[0].x, rows[1].x);
        assert.equal(rows[1].x, rows[2].x);
        await page.mouse.up();
        const result = await source.boundingBox();
        checkLanding(result, landing);
        if (edge === "left" || edge === "right") {
          near(result.height, workspace.height);
          near(result.y, workspace.y);
          near(
            edge === "right" ? result.x + result.width : result.x,
            edge === "right" ? workspace.x + workspace.width : workspace.x,
          );
        } else {
          near(result.width, workspace.width);
          near(result.x, workspace.x);
          near(
            edge === "bottom" ? result.y + result.height : result.y,
            edge === "bottom" ? workspace.y + workspace.height : workspace.y,
          );
        }
        assert.equal(await page.locator(".dock-outer-layer").count(), 0);
        await page.reload();
        assert.deepEqual(await source.boundingBox(), result);
      } finally {
        await page.close();
      }
    },
  );
}

test("outer guides reserve real space and skip a nested, full-height panel", async () => {
  const page = await fixture.browser.newPage({
    viewport: sizes[0],
    reducedMotion: "reduce",
  });
  try {
    const panel = (id) => ({ kind: "panel", id });
    const row = (a, b) => ({ kind: "split", axis: "row", ratio: 0.29, a, b });
    const active = row(row(panel("joints"), panel("head")), {
      kind: "split",
      axis: "column",
      ratio: 0.46,
      a: panel("camera"),
      b: panel("motion"),
    });
    await page.addInitScript(
      (active) =>
        localStorage.setItem(
          "pacmahs.workspace.layouts",
          JSON.stringify({ version: 1, active, saved: [] }),
        ),
      active,
    );
    await page.goto(fixture.url);
    const header = await page
      .locator("[data-panel=motion] .panel-header")
      .boundingBox();
    assert(header);
    const before = await geometry(page);
    const x = header.x + header.width / 2,
      y = header.y + 12;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 8, y);
    const guides = page.locator(".dock-outer-layer .dock-rail:visible");
    assert.deepEqual(
      (await guides.evaluateAll((ns) => ns.map((n) => n.dataset.side))).sort(),
      ["bottom", "right", "top"],
    );
    const inset = await geometry(page);
    assert(inset.panel[0].box.top > before.panel[0].box.top);
    await checkGuideClearance(page);
    const local = page.locator(".dock-rail[data-for=joints][data-side=left]");
    const l = await local.boundingBox();
    assert(l);
    await page.mouse.move(l.x + l.width / 2, l.y + l.height / 2);
    await page
      .locator("[data-dock-slot=motion][data-target=joints]")
      .waitFor({ timeout: 2000 });
    await checkGuideClearance(page);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.deepEqual(await geometry(page), before);
    assert.equal(await guides.count(), 0);
  } finally {
    await page.close();
  }
});

async function checkGuideClearance(page) {
  const overlaps = await page.evaluate(() => {
    const panes = [
      ...document.querySelectorAll("#dock article,#dock [data-dock-slot]"),
    ].map((e) => e.getBoundingClientRect());
    return [...document.querySelectorAll(".dock-outer-layer .dock-rail")]
      .filter((e) => {
        const r = e.getBoundingClientRect();
        return (
          r.width &&
          r.height &&
          panes.some(
            (p) =>
              Math.min(p.right, r.right) > Math.max(p.left, r.left) + 0.5 &&
              Math.min(p.bottom, r.bottom) > Math.max(p.top, r.top) + 0.5,
          )
        );
      })
      .map((e) => e.dataset.side);
  });
  assert.deepEqual(overlaps, [], "workspace rails stay outside every pane");
}

async function settledDock(page) {
  await page.waitForFunction(
    () => !document.querySelector("#dock [data-dock-animating]"),
  );
}

function checkLanding(box, label) {
  assert(box && label);
  const [width, height] = label.split(" × ").map(parseFloat);
  assert(
    Math.abs(width - box.width) <= 1 && Math.abs(height - box.height) <= 1,
    label + " should match " + box.width + " × " + box.height,
  );
}

test("tight grids trim or omit side guides without crossing panel minima", async () => {
  const page = await fixture.browser.newPage({
    viewport: { width: 860, height: 860 },
    reducedMotion: "reduce",
  });
  try {
    await page.addInitScript(() => {
      const row = {
        kind: "split",
        axis: "row",
        ratio: 0.5,
        a: { kind: "panel", id: "camera" },
        b: { kind: "panel", id: "joints" },
      };
      const active = {
        kind: "split",
        axis: "column",
        ratio: 0.6,
        a: row,
        b: { kind: "panel", id: "motion" },
      };
      localStorage.setItem(
        "pacmahs.workspace.layouts",
        JSON.stringify({ version: 1, active, saved: [] }),
      );
    });
    await page.goto(fixture.url);
    const dock = page.locator("#dock");
    // Constrain the dock itself to test the guides independently of the
    // compact breakpoint and the width of the shell.
    // Leave room for 9 px on each side, then just 3 px (not a usable guide).
    for (const spare of [18, 6]) {
      await dock.evaluate(
        (node, width) => {
          node.style.width = width + "px";
        },
        390 + 6 + 306 + spare,
      );
      const before = await geometry(page);
      const grip = await page
        .locator("[data-panel=joints] .panel-header")
        .boundingBox();
      assert(grip);
      const x = grip.x + grip.width / 2,
        y = grip.y + 13;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 8, y);
      const side = page.locator(
        ".dock-outer-layer :is([data-side=left],[data-side=right])",
      );
      assert.equal(await side.count(), spare === 18 ? 2 : 0);
      if (spare === 18)
        assert.equal((await side.first().boundingBox()).width, 9);
      const during = await geometry(page);
      const minimum = {
        camera: [390, 236],
        joints: [306, 226],
        motion: [228, 176],
      };
      for (const { id, box } of during.panel) {
        const [w, h] = minimum[id];
        assert(box.width >= w && box.height >= h, id + " must stay usable");
      }
      await checkGuideClearance(page);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      assert.deepEqual(await geometry(page), before);
    }
  } finally {
    await page.close();
  }
});
