import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

// Use the real Rust reader, replaying its snapshots only at the Tauri IPC boundary.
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
      (s) =>
        s.connection.source === "simulator" &&
        !s.profile &&
        s.connection.status === "connected",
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
      // Replay model data through the real connection dialog and poll code.
      // Rebase only the receive clock: captured snapshots are already older than the TTL.
      await page.addInitScript(
        ({ samples, off }) => {
          window.isTauri = true;
          const replay = (index) => {
            const s = samples[index];
            for (const reading of [
              s.joints,
              s.camera,
              s.imu,
              s.head.feedback,
              s.odometry,
            ])
              if (reading.status === "available")
                reading.sample.receivedAtMs = Date.now();
            return s;
          };
          window.__TAURI_INTERNALS__ = {
            transformCallback: () => 1,
            invoke: async (method, args) => {
              if (method === "k1_list_profiles")
                return { profiles: [], readerAvailable: false };
              if (
                method === "k1_connect" &&
                args.request.source === "simulator"
              )
                return replay(0);
              if (method === "k1_get_snapshot")
                return new Promise((resolve) => {
                  window.nextFrame = (i) => {
                    delete window.nextFrame;
                    resolve(replay(i));
                  };
                });
              if (method === "k1_disconnect") return off;
              if (method.startsWith("k1_"))
                throw new Error("unexpected K1 call: " + method);
              return null;
            },
          };
        },
        { samples, off },
      );
      await page.goto(fixture.url, { waitUntil: "networkidle" });
      const openConnection = async () => {
        const tab = page.locator('[data-page="connection"]');
        if (await tab.count()) await tab.click();
      };
      const show = async (index) => {
        await page.waitForFunction(() => !!window.nextFrame);
        await page.evaluate((i) => window.nextFrame(i), index);
        await page.waitForFunction(
          (expected) =>
            document.querySelector(".live-camera")?.src.endsWith(expected),
          samples[index].camera.sample.value.jpegBase64,
        );
      };
      const image = page.locator('[data-panel="camera"] .live-camera');
      const status = page.locator('[data-panel="joints"]');
      const rows = status.locator("tbody tr");
      assert.equal(await image.count(), 0);
      assert.equal(await rows.first().locator("td").nth(1).textContent(), "—");

      await openConnection();
      await page.locator("#k1-simulator").click();
      await page.locator("#simulator-connect").click();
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
      for (let index = 1; index < samples.length; index++) {
        await show(index);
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
      await openConnection();
      await page.locator("#k1-stop").click();
      await page
        .locator("#state")
        .filter({ hasText: "Нет подключения." })
        .waitFor();
      await page.locator('[data-page="dashboard"]').click();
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
