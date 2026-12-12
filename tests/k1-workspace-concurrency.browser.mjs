import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const saved = (page) =>
  page.evaluate(() =>
    JSON.parse(localStorage.getItem("pacmahs.workspace.layouts")).saved.map(
      ({ name }) => name,
    ),
  );

async function save(page, name) {
  await page.locator("#save").click();
  await page.locator("#name").fill(name);
  await page.locator("#save-dialog button.primary").click();
}
test("a stale workspace cannot overwrite names from another open window", async () => {
  const context = await fixture.browser.newContext({
    viewport: { width: 1200, height: 800 },
  });
  try {
    const a = await context.newPage();
    const b = await context.newPage();
    await Promise.all([a.goto(fixture.url), b.goto(fixture.url)]);
    await save(a, "Первая");
    await a.getByText("Раскладка «Первая» сохранена").waitFor();
    await save(b, "Вторая");
    await b
      .getByText("Другое окно изменило раскладки.", { exact: false })
      .waitFor();
    assert.deepEqual(await saved(b), ["Первая"]);
    assert.equal(
      await b.locator("#layouts option").filter({ hasText: "Вторая" }).count(),
      1,
    );
    await b.locator("#reload-workspace").click();
    await b.locator('#confirm-dialog [value="accept"]').click();
    await b.getByText("Открыта последняя сохранённая раскладка.").waitFor();
    await save(b, "Вторая");
    await b.getByText("Раскладка «Вторая» сохранена").waitFor();
    assert.deepEqual(await saved(a), ["Первая", "Вторая"]);
  } finally {
    await context.close();
  }
});
