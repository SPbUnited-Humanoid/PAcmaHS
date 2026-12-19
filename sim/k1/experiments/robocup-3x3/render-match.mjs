import { readFile, mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "vite";
import { webkit } from "playwright";
const project = fileURLToPath(new URL("../../../../", import.meta.url));
if (!process.argv[2] || !process.argv[3])
  throw Error(
    "Usage: node render-match.mjs TRACE OUTPUT [SECONDS] [LABEL] [EVENTS]",
  );
const input = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const length = Number(process.argv[4] ?? 120);
const label = process.argv[5] ?? "RoboCup Demo · 3×3 · 3e15f4b";
if (!Number.isFinite(length) || length < 1 || length > 600)
  throw Error("Invalid export length");
const fps = 10;
const events = process.argv[6]
  ? (await readFile(process.argv[6], "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  : [];
const frames = (await readFile(input, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line))
  .filter((f) => !f.paused && Number.isFinite(f.matchTime));
const active = frames.findIndex((f) => f.matchTime > 0);
if (active < 0 || frames.length < 3) throw Error("No running match frames");
frames.splice(0, active);
const origin = frames[0].matchTime;
if (frames.at(-1).matchTime - origin < length - 0.15)
  throw Error(
    "Insufficient recorded match time: " + (frames.at(-1).matchTime - origin),
  );
for (let i = 0; i < frames.length; i++) {
  const f = frames[i],
    prior = frames[i - 1];
  if (
    f.matchEpoch !== frames[0].matchEpoch ||
    f.robots.length !== 6 ||
    f.robots.some((p) => !p.links || Object.keys(p.links).length < 20)
  )
    throw Error("Not one recorded six-player 3D scene");
  if (
    prior &&
    (f.matchTime <= prior.matchTime || f.matchTime - prior.matchTime > 0.26)
  )
    throw Error(
      "Missing or repeated simulation time: " + [prior.matchTime, f.matchTime],
    );
}
const cacheDir = await mkdtemp(resolve(tmpdir(), "k1-replay-vite-"));
let browser, encoder, server;
try {
  server = await createServer({
    root: project,
    configFile: false,
    cacheDir,
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [
      {
        name: "record-page",
        configureServer(s) {
          s.middlewares.use("/replay", (_req, res) => {
            res.setHeader("content-type", "text/html; charset=utf-8");
            res.end(
              `<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#101818;color:white;font:600 16px system-ui}#view{position:fixed;inset:0;overflow:hidden}#legend{position:fixed;z-index:3;left:16px;top:16px;padding:8px 12px;border-radius:8px;background:#0d2222dc;font-variant-numeric:tabular-nums}</style><div id="view"></div><div id="legend"></div>`,
            );
          });
        },
      },
    ],
  });
  await server.listen();
  browser = await webkit.launch();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
  });
  await page.goto(
    "http://127.0.0.1:" + server.httpServer.address().port + "/replay",
  );
  await page.evaluate(
    async ({ first, label }) => {
      const { createSim3dViewport } = await import("/src/sim-3d-renderer.ts");
      window.renderIssue = "";
      window.view = createSim3dViewport(document.getElementById("view"), {
        onSelect() {},
        onMove() {},
        onError(e) {
          window.renderIssue = e ?? "";
        },
      });
      window.view.setCameraMode("free");
      window.drawFrame = (f, t, caption = "") => {
        window.view.update(f);
        document.getElementById("legend").textContent =
          label +
          "  |  " +
          String(Math.floor(t / 60)).padStart(2, "0") +
          ":" +
          String(Math.floor(t) % 60).padStart(2, "0") +
          "." +
          (Math.floor(t * 10) % 10) +
          (caption ? "  |  " + caption : "");
        return new Promise((ok) =>
          requestAnimationFrame(() => requestAnimationFrame(ok)),
        );
      };
      await window.drawFrame(first, 0);
    },
    { first: frames[0], label },
  );
  await page.waitForFunction(
    () =>
      window.renderIssue ||
      document.querySelector("canvas")?.getAttribute("aria-busy") === "false",
    {},
    { timeout: 30000 },
  );
  if (await page.evaluate(() => window.renderIssue))
    throw Error(await page.evaluate(() => window.renderIssue));
  encoder = spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-n",
      "-f",
      "image2pipe",
      "-c:v",
      "mjpeg",
      "-framerate",
      String(fps),
      "-i",
      "pipe:0",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      output,
    ],
    { stdio: ["pipe", "ignore", "inherit"] },
  );
  const done = once(encoder, "close");
  encoder.stdin.on("error", () => {
    /* FFmpeg exit is reported below. */
  });
  let j = 0;
  for (let i = 0; i < Math.round(length * fps); i++) {
    const t = i / fps;
    while (
      j + 1 < frames.length &&
      frames[j + 1].matchTime <= origin + t + 0.001
    )
      j++;
    const when = origin + t;
    const steps = events.filter(
      (e) =>
        e.kind === "recovery" &&
        (e.status === "stood" || e.status === "failed") &&
        when >= e.at &&
        when - e.at < 1.6,
    );
    const freshBall = events.some(
      (e) =>
        e.kind === "ball" &&
        e.response === "moved" &&
        when >= e.actual_time &&
        when - e.actual_time < 1.5,
    );
    const actor = (id) =>
      id.startsWith("blue")
        ? "Синий №" + id.slice(-1)
        : "Красный №" + id.slice(-1);
    const caption = [
      t < 2.1 ? "Вратари начинают у своих ворот" : "",
      ...steps.map((e) => {
        const outcome =
          e.status === "failed"
            ? "Не встал"
            : e.mechanism === "joint-torques"
              ? "Встал"
              : "Сброс позы";
        return actor(e.robot) + ": " + outcome;
      }),
      freshBall ? "Мяч переставлен оператором" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    await page.evaluate(
      ({ frame, t, caption }) => window.drawFrame(frame, t, caption),
      { frame: frames[j], t, caption },
    );
    if (
      !encoder.stdin.write(
        await page.screenshot({ type: "jpeg", quality: 86, timeout: 10000 }),
      )
    )
      await Promise.race([
        once(encoder.stdin, "drain"),
        done.then(([code]) => {
          throw Error("FFmpeg exited: " + code);
        }),
      ]);
    if (i % 100 === 0)
      console.log("rendered", i, "/", Math.round(length * fps));
  }
  encoder.stdin.end();
  const [code] = await done;
  if (code) throw Error("ffmpeg " + code);
  console.log(output);
} finally {
  encoder?.kill();
  await browser?.close();
  await server?.close();
  await rm(cacheDir, { recursive: true, force: true });
}
