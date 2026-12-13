import { after, before } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, webkit } from "playwright";
import { createServer } from "vite";

// Each test worker gets a disposable browser and a private Vite cache.
export function workspaceBrowser() {
  const fixture = {};
  let server, cacheDir;
  before(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "pacmahs-ui-"));
    server = await createServer({
      configFile: false,
      cacheDir,
      server: { host: "127.0.0.1", port: 0 },
    });
    await server.listen();
    fixture.url = "http://127.0.0.1:" + server.httpServer.address().port;
    const engine = process.env.PACMAHS_BROWSER === "webkit" ? webkit : chromium;
    fixture.browser = await engine.launch({
      ...(engine === chromium && process.env.PACMAHS_CHROMIUM_PATH
        ? { executablePath: process.env.PACMAHS_CHROMIUM_PATH }
        : {}),
    });
  });
  after(async () => {
    try {
      await fixture.browser?.close();
    } finally {
      try {
        await server?.close();
      } finally {
        if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
      }
    }
  });
  return fixture;
}

export async function openSources(page) {
  if (!(await page.locator("#connection").isVisible()))
    await page.locator("#source-toggle").click();
}
export async function openDemo(page) {
  await openSources(page);
  await page.locator("#demo").click();
}
