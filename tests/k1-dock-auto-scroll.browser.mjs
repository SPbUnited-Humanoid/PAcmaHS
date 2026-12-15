import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const canvasSelector = "#canvas";
const stateKey = "pacmahs.workspace.layouts";
const compact = { width: 480, height: 520 };
const wide = { width: 1440, height: 900 };

function edgeScrollRegressions(fixture) {
  function probe(name, size, run) {
    test(name, async () => {
      const page = await fixture.browser.newPage({
        viewport: size,
        reducedMotion: "reduce",
      });
      try {
        await page.goto(fixture.url);
        const canvas = page.locator(canvasSelector);
        const viewport = async () => {
          const box = await canvas.boundingBox();
          const height = await canvas.evaluate((el) => el.clientHeight);
          return {
            top: box.y,
            bottom: box.y + height,
            middle: box.y + height / 2,
          };
        };
        const panel = (id) => page.locator(`#dock article[data-panel="${id}"]`);
        const drag = async (id) => {
          const header = panel(id).locator(".panel-header");
          await header.scrollIntoViewIfNeeded();
          const box = await header.boundingBox();
          const x = box.x + box.width / 2;
          await page.mouse.move(x, box.y + box.height / 2);
          await page.mouse.down();
          return x;
        };
        const scroll = () => canvas.evaluate((el) => el.scrollTop);
        const stableScroll = () =>
          canvas.evaluate(async (el) => {
            const values = [el.scrollTop];
            for (let frame = 0; frame < 8; frame++) {
              await new Promise(requestAnimationFrame);
              values.push(el.scrollTop);
            }
            return values;
          });
        const order = () =>
          page
            .locator("#dock article")
            .evaluateAll((items) => items.map((item) => item.dataset.panel));
        const stored = () =>
          page.evaluate((k) => localStorage.getItem(k), stateKey);
        const moved = (start, delta) =>
          page.waitForFunction(
            ({ start, delta }) => {
              const amount =
                document.querySelector("#canvas").scrollTop - start;
              return Math.sign(delta) * amount >= Math.abs(delta);
            },
            { start, delta },
            { timeout: 2500 },
          );
        const clean = () =>
          page.locator(".panel-drag-preview").waitFor({ state: "detached" });
        await panel("joints").waitFor();
        await run({
          page,
          canvas,
          viewport,
          panel,
          drag,
          scroll,
          stableScroll,
          order,
          stored,
          moved,
          clean,
        });
      } finally {
        await page.close();
      }
    });
  }

  probe(
    "compact drag scrolls down at a stationary pointer, stops away from the edge and Escape preserves the layout",
    compact,
    async ({
      page,
      canvas,
      viewport,
      drag,
      scroll,
      stableScroll,
      order,
      stored,
      moved,
      clean,
    }) => {
      const before = await order();
      const beforeStored = await stored();
      const { bottom, middle } = await viewport();
      const box = await canvas.boundingBox();
      await page.mouse.move(box.x + box.width / 2, bottom - 10);
      assert.ok((await stableScroll()).every((value) => value === 0));
      const x = await drag("joints");
      const start = await scroll();
      assert.ok(
        await canvas.evaluate((el) => el.scrollHeight - el.clientHeight > 200),
      );
      await page.mouse.move(x, bottom - 10, { steps: 6 });
      await page.locator(".panel-drag-preview").waitFor();
      await moved(start, 35); // No wheel or follow-up pointer event.
      await page.mouse.move(x, middle);
      const values = await stableScroll();
      assert.ok(
        values.every((value) => value === values[0]),
        `scroll continued away from edge: ${values}`,
      );
      await page.mouse.move(x, bottom - 10);
      await moved(values.at(-1), 20);
      await page.keyboard.press("Escape"); // Cancel during ongoing scrolling.
      await clean();
      const stopped = await stableScroll();
      assert.ok(
        stopped.every((value) => value === stopped[0]),
        `scroll continued after Escape: ${stopped}`,
      );
      await page.mouse.up();
      assert.deepEqual(await order(), before);
      assert.equal(await stored(), beforeStored);
    },
  );

  probe(
    "compact drag scrolls up at a stationary pointer and drops onto a newly visible panel",
    compact,
    async ({ page, viewport, panel, drag, scroll, order, moved, clean }) => {
      const before = await order();
      const x = await drag("temperatures");
      const start = await scroll();
      const { top } = await viewport();
      assert.ok(start > 200);
      assert.ok((await panel("joints").boundingBox()).y < top);
      await page.mouse.move(x, top + 10, { steps: 6 });
      await page.locator(".panel-drag-preview").waitFor();
      await moved(start, -35);
      await page.waitForFunction(
        () => document.querySelector("#canvas").scrollTop <= 1,
        null,
        { timeout: 8000 },
      );
      const target = await panel("joints").boundingBox();
      assert.ok(target.y + 10 >= top);
      await page.mouse.move(x, target.y + 10);
      const slot = page.locator('[data-dock-slot="temperatures"]');
      await slot.waitFor({ timeout: 2500 });
      await page.mouse.up();
      await clean();
      assert.deepEqual(await order(), [
        "temperatures",
        ...before.filter((id) => id !== "temperatures"),
      ]);
      await page.reload();
      assert.equal((await order())[0], "temperatures");
    },
  );

  probe(
    "leaving the viewport horizontally and resizing cancel ongoing edge scroll",
    compact,
    async ({
      page,
      viewport,
      drag,
      scroll,
      stableScroll,
      order,
      stored,
      moved,
      clean,
    }) => {
      const before = await order();
      const beforeStored = await stored();
      const { bottom } = await viewport();
      const x = await drag("joints");
      const start = await scroll();
      await page.mouse.move(x, bottom - 10, { steps: 6 });
      await page.locator(".panel-drag-preview").waitFor();
      await moved(start, 35);
      const left = (await page.locator(canvasSelector).boundingBox()).x;
      await page.mouse.move(left - 2, bottom - 10);
      const values = await stableScroll();
      assert.ok(
        values.every((value) => value === values[0]),
        `scroll continued outside viewport: ${values}`,
      );
      await page.mouse.move(x, bottom - 10);
      await moved(values.at(-1), 35);
      await page.setViewportSize({ width: 640, height: 560 });
      await clean();
      const stopped = await stableScroll();
      assert.ok(
        stopped.every((value) => value === stopped[0]),
        `scroll continued after resize: ${stopped}`,
      );
      await page.mouse.up();
      assert.deepEqual(await order(), before);
      assert.equal(await stored(), beforeStored);
    },
  );

  probe(
    "painted rails change the proposed target under a stationary edge-scroll pointer",
    compact,
    async ({ page, viewport, drag, scroll, moved, clean }) => {
      const { bottom } = await viewport();
      const x = await drag("joints");
      const start = await scroll();
      await page.mouse.move(x, bottom - 10, { steps: 6 });
      await page.locator(".panel-drag-preview").waitFor();
      const initial = await page
        .locator("#dock")
        .evaluate(
          (dock) =>
            dock.querySelector("[data-dock-slot]")?.dataset.target ?? null,
        );
      await moved(start, 35);
      await page.waitForFunction(
        (initial) => {
          const current =
            document.querySelector("[data-dock-slot]")?.dataset.target;
          return current && current !== initial;
        },
        initial,
        { timeout: 5000 },
      );
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await clean();
    },
  );

  probe(
    "wide drag at the bottom edge does not create scroll in a viewport with no overflow",
    wide,
    async ({ page, canvas, viewport, drag, stableScroll, clean }) => {
      const overflow = () =>
        canvas.evaluate((el) => el.scrollHeight - el.clientHeight);
      assert.ok((await overflow()) <= 1);
      const { bottom } = await viewport();
      const x = await drag("joints");
      await page.mouse.move(x, bottom - 10, { steps: 6 });
      await page.locator(".panel-drag-preview").waitFor();
      const values = await stableScroll();
      assert.ok(
        values.every((value) => value === 0),
        `scroll with no overflow: ${values}`,
      );
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await clean();
      assert.ok((await overflow()) <= 1);
    },
  );
}

edgeScrollRegressions(workspaceBrowser());
