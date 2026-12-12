import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

// Use the real Rust reader, without exposing a profile, API or test hook in a build.
async function readSamples() {
  const { stdout } = await promisify(execFile)(
    "cargo",
    [
      "test",
      "--locked",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--lib",
      "k1::simulator_contract::panel_samples",
      "--",
      "--exact",
      "--ignored",
      "--nocapture",
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
  const samples = stdout
    .split("\n")
    .filter((line) => line.startsWith("K1-PANEL "))
    .map((line) => JSON.parse(line.slice(9)));
  assert.equal(samples.length, 21);
  const off = samples.pop();
  assert.equal(off.connection.status, "disconnected");
  assert.ok(
    samples.every(
      (s) => !s.connection.source && s.connection.status === "connected",
    ),
  );
  return { samples, off };
}

test("K1 panels display the simulator reader and clear on disconnect at both widths", async () => {
  const { samples, off } = await readSamples();
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 800, height: 700 },
  ]) {
    const page = await fixture.browser.newPage({ viewport });
    try {
      // Only this test page can inject snapshots. Bypass the connection UI entirely.
      await page.route("**/src/main.ts*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          body:
            (await response.text()) +
            `
            document.querySelector("#robot").hidden = true;
            sessionStatus("Симулятор · тест панелей");
            window.renderTestSample = applyLive;
          `,
        });
      });
      await page.goto(fixture.url, { waitUntil: "networkidle" });
      const show = (s) =>
        page.evaluate((sample) => window.renderTestSample(sample), s);
      const image = page.locator('[data-panel="camera"] .live-camera');
      const status = page.locator('[data-panel="joints"]');
      const rows = status.locator("tbody tr");
      assert.equal(await image.count(), 0);
      assert.equal(await rows.first().locator("td").nth(1).textContent(), "—");

      await show(samples[0]);
      await image.waitFor({ state: "visible" });
      assert.deepEqual(
        await image.evaluate((img) => [img.naturalWidth, img.naturalHeight]),
        [544, 448],
      );
      assert.equal(await rows.count(), 22);
      assert.ok(
        await rows.evaluateAll((items) =>
          items.every(
            ({ cells }) =>
              Number.isFinite(Number(cells[1].textContent)) &&
              cells[4].textContent === "—",
          ),
        ),
      );
      const old = await image.getAttribute("src");
      await status.locator('[data-status="Sensors"]').click();
      const sensors = status.locator('table[aria-label="IMU"] tbody tr');
      const odom = status.locator('table[aria-label="Одометрия"] tbody tr');
      assert.equal(await sensors.count(), 3);
      assert.equal(await odom.count(), 1);
      let changed = false;
      for (const sample of samples.slice(1)) {
        await show(sample);
        if ((await image.getAttribute("src")) !== old) changed = true;
      }
      assert.ok(changed, "the camera must not freeze on the first frame");
      assert.ok(
        await image.evaluate(
          (img, expected) => img.src.endsWith(expected),
          samples.at(-1).camera.sample.value.jpegBase64,
        ),
      );
      assert.equal(
        await sensors.last().locator("td").last().textContent(),
        samples.at(-1).imu.sample.value.acc[2].toFixed(3),
      );
      assert.equal(
        await odom.locator("td").nth(1).textContent(),
        samples
          .at(-1)
          .odometry.sample.value.x.toFixed(3)
          .replace(/^-0\.000$/, "0.000"),
      );
      await show(off);
      assert.equal(await image.count(), 0);
      assert.equal(await sensors.count(), 0);
      assert.equal(await odom.count(), 0);
      await status.locator('[data-status="Joints"]').click();
      assert.equal(await rows.first().locator("td").nth(1).textContent(), "—");
    } finally {
      await page.close();
    }
  }
});
