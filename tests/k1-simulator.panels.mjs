import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();

// Replay the two outputs of the real Rust reader only at the Tauri IPC boundary.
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
  const parse = (prefix) =>
    stdout
      .split("\n")
      .filter((line) => line.startsWith(prefix))
      .map((line) => JSON.parse(line.slice(prefix.length)));
  const samples = parse("K1-PANEL ");
  const frames = parse("K1-VIDEO ");
  assert.equal(samples.length, 21);
  assert.equal(frames.length, 20);
  const off = samples.pop();
  assert.equal(off.connection.status, "disconnected");
  const sessionId = samples[0].simulatorCameraSession;
  assert.ok(Number.isSafeInteger(sessionId) && sessionId > 0);
  for (const [index, sample] of samples.entries()) {
    assert.equal(sample.connection.source, "simulator");
    assert.equal(sample.connection.status, "connected");
    assert.equal(sample.profile, undefined);
    assert.equal(sample.camera.status, "unavailable");
    assert.equal(sample.simulatorCameraSession, sessionId);
    assert.deepEqual(frames[index].player, sample.simulatorPlayer ?? null);
    assert.ok(frames[index].sequence > (frames[index - 1]?.sequence ?? 0));
  }
  return { samples, frames, off, sessionId };
}

test("K1 panels display the simulator reader and clear on disconnect at both widths", async () => {
  const { samples, frames, off, sessionId } = await readSamples();
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 800, height: 700 },
  ]) {
    const page = await fixture.browser.newPage({ viewport });
    try {
      // Replay model data through the real connection dialog and poll code.
      // Rebase only the receive clock: captured snapshots are already older than the TTL.
      await page.addInitScript(
        ({ samples, frames, off }) => {
          window.isTauri = true;
          const replay = (index) => {
            const s = samples[index];
            for (const reading of [
              s.joints,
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
              if (method === "k1_next_simulator_camera")
                return new Promise((resolve) => {
                  window.cameraRequest = {
                    sessionId: args.sessionId,
                    after: args.after,
                    resolve: (index) => {
                      delete window.cameraRequest;
                      resolve({ active: true, frame: frames[index] });
                    },
                    end: () => resolve({ active: false, frame: null }),
                  };
                });
              if (method === "k1_disconnect") {
                window.cameraRequest?.end();
                delete window.cameraRequest;
                return off;
              }
              if (method.startsWith("k1_"))
                throw new Error("unexpected K1 call: " + method);
              return null;
            },
          };
        },
        { samples, frames, off },
      );
      await page.goto(fixture.url, { waitUntil: "networkidle" });
      const image = page.locator('[data-panel="camera"] .live-camera');
      const showVideo = async (index) => {
        await page.waitForFunction(() => !!window.cameraRequest, null, {
          timeout: 5000,
        });
        const request = await page.evaluate((i) => {
          const { sessionId, after, resolve } = window.cameraRequest;
          resolve(i);
          return { sessionId, after };
        }, index);
        assert.deepEqual(request, {
          sessionId,
          after: frames[index - 1]?.sequence ?? null,
        });
        await page.waitForFunction((expected) => {
          const img = document.querySelector(".live-camera");
          return (
            img &&
            !img.hidden &&
            img.complete &&
            img.naturalWidth > 0 &&
            img.getAttribute("src") === "data:image/jpeg;base64," + expected
          );
        }, frames[index].jpegBase64);
      };
      const status = page.locator('[data-panel="joints"]');
      const rows = status.locator("tbody tr");
      assert.equal(await image.count(), 0);
      assert.equal(await rows.first().locator("td").nth(1).textContent(), "—");

      await page.locator("#source-toggle").click();
      await page.locator("#k1-simulator").click();
      await page.locator("#simulator-connect").click();
      await showVideo(0);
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
      // Deliver every frame while the first independent telemetry poll is held.
      // An implementation that couples video to snapshots cannot pass this.
      await page.waitForFunction(() => !!window.nextFrame);
      let changed = false;
      for (let index = 1; index < frames.length; index++) {
        await showVideo(index);
        if ((await image.getAttribute("src")) !== old) changed = true;
      }
      assert.ok(changed, "the camera must not freeze on the first frame");
      assert.equal(
        await image.getAttribute("src"),
        "data:image/jpeg;base64," + frames.at(-1).jpegBase64,
      );

      // Release telemetry before disconnecting and check separate UI updates.
      await page.evaluate((i) => window.nextFrame(i), samples.length - 1);
      await page.waitForFunction(() => !!window.nextFrame);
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
