import assert from "node:assert/strict";
import { test } from "node:test";
import { openSources, workspaceBrowser } from "./browser-fixture.mjs";

const fixture = workspaceBrowser();
const panel = "[data-k1-control]";
const mode = (page, value) =>
  page.locator(panel).locator('[data-k1-mode="' + value + '"]');
const current = (page) => page.locator("[data-k1-control-current]");
const result = (page) => page.locator("[data-k1-control-result]");

async function createPage(t) {
  const page = await fixture.browser.newPage({
    viewport: { width: 1360, height: 900 },
  });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.addInitScript(() => {
    window.isTauri = true;
    const qa = (window.virtualModeQa = {
      phase: "idle",
      source: "",
      sessionId: "test-simulator-a",
      matchEpoch: 5,
      generation: 11,
      playerEpoch: 7,
      bodyMode: "DAMP",
      revision: 2,
      time: 10,
      snapshots: 0,
      droppedWorldReads: 0,
      heldWorldReads: [],
      starts: 0,
      stops: 0,
      commands: [],
      unexpected: [],
      pending: [],
    });
    const physical = { id: "physical", label: "Read-only K1 fixture" };
    const callbacks = [];
    const player = () => ({ id: "blue-1", epoch: qa.playerEpoch });
    const unavailable = { status: "unavailable", reason: "no_sample" };
    const snapshot = () => ({
      connection: { status: "connected", source: qa.source },
      ...(qa.source === "simulator"
        ? { simulatorPlayer: player() }
        : { profile: physical }),
      joints: {
        status: "available",
        sample: {
          receivedAtMs: Date.now(),
          value: [{ index: 0, name: "fixture_joint" }],
        },
      },
      head: { feedback: unavailable },
      imu: unavailable,
      temperatures: unavailable,
      camera: unavailable,
      odometry: unavailable,
      battery: unavailable,
    });
    const world = (bodyMode = qa.bodyMode, revision = qa.revision) => ({
      field: { length: 14, width: 9 },
      robotCount: { min: 1, max: 6 },
      presets: [],
      matchEpoch: qa.matchEpoch,
      simTime: qa.time,
      matchTime: qa.time,
      paused: true,
      ball: { x: 0, y: 0 },
      telemetrySource: player(),
      robots: [
        {
          id: "blue-1",
          team: "blue",
          active: true,
          mode: "active",
          codeStatus: "running",
          bodyMode,
          bodyModeRevision: revision,
          generation: qa.generation,
          fallen: false,
          x: -1,
          y: 0,
          yaw: 0,
        },
      ],
    });
    const status = () => ({
      phase: qa.phase,
      sessionId: qa.phase === "running" ? qa.sessionId : null,
    });
    window.__TAURI_INTERNALS__ = {
      transformCallback: (handler) => callbacks.push(handler) - 1,
      invoke: async (method, args) => {
        if (method === "plugin:event|listen") {
          if (args.event === "workspace-layout-action")
            window.onLayout = callbacks[args.handler];
          return 7;
        }
        if (method === "k1_list_profiles")
          return { readerAvailable: true, profiles: [physical] };
        if (method === "k1_sim_start") {
          qa.starts += 1;
          qa.phase = "running";
          return status();
        }
        if (method === "k1_sim_status") return status();
        if (method === "k1_sim_stop") {
          qa.stops += 1;
          qa.phase = "stopped";
          return status();
        }
        if (method === "k1_connect" && args.request.source === "simulator") {
          qa.source = "simulator";
          return snapshot();
        }
        if (method === "k1_connect_pinned" && args.robotId === physical.id) {
          qa.source = "stock_sdk";
          return snapshot();
        }
        if (method === "k1_get_snapshot") {
          if (qa.readerLost && qa.source === "simulator")
            return {
              connection: {
                status: "disconnected",
                source: "simulator",
                reason: "sdk_reader_exited",
              },
            };
          return snapshot();
        }
        if (method === "k1_disconnect") {
          qa.source = "";
          return { connection: { status: "disconnected" } };
        }
        if (method === "k1_sim_request") {
          if (args.request.type === "snapshot") {
            qa.snapshots += 1;
            if (qa.dropWorldReads) {
              qa.droppedWorldReads += 1;
              throw new Error("Virtual world read disconnected");
            }
            if (qa.holdWorldSession && args.sessionId === qa.holdWorldSession) {
              const late = world("PREP", qa.revision + 1);
              return new Promise((resolve) =>
                qa.heldWorldReads.push(() => resolve(late)),
              );
            }
            return qa.replay
              ? world(qa.replay.mode, qa.replay.revision)
              : world();
          }
          if (args.request.type === "setBodyMode") {
            qa.commands.push(args);
            if (
              qa.source !== "simulator" ||
              qa.phase !== "running" ||
              args.sessionId !== qa.sessionId ||
              args.request.matchEpoch !== qa.matchEpoch ||
              args.request.expectedGeneration !== qa.generation ||
              args.request.expectedBodyModeRevision !== qa.revision
            ) {
              qa.unexpected.push(method);
              throw new Error("Unowned test simulator mutation");
            }
            // Mutation acknowledgement and later world reads are controlled separately.
            const ack = world(args.request.mode, qa.revision + 1);
            return new Promise((resolve, reject) =>
              qa.pending.push({
                ack: () => resolve(ack),
                refuse: () =>
                  reject(
                    new Error(
                      "Reset the fallen virtual robot on the field first",
                    ),
                  ),
              }),
            );
          }
        }
        if (method.startsWith("k1_")) {
          qa.unexpected.push(method);
          throw new Error("Unexpected native K1 command: " + method);
        }
        return null;
      },
    };
  });
  await page.goto(fixture.url);
  await page.waitForFunction(() => !!window.onLayout);
  await page.evaluate(() => window.onLayout({ payload: "add:k1control" }));
  await page.locator(panel).waitFor();
  return page;
}

async function startSimulator(page) {
  await openSources(page);
  await page.locator("#k1-simulator").click();
  await page.locator("#simulator-start").click();
  await page.locator("html[data-simulator] #simulator-panel").waitFor();
  await waitForMode(page, "DAMP");
}

async function waitForMode(page, value) {
  await current(page)
    .filter({ hasText: new RegExp("^Режим: " + value + "$") })
    .waitFor();
}

async function waitForRequest(page, total) {
  await page.waitForFunction(
    (count) => window.virtualModeQa.pending.length === count,
    total,
  );
}

const sent = (page) => page.evaluate(() => window.virtualModeQa.commands);
const reads = (page) => page.evaluate(() => window.virtualModeQa.snapshots);
const waitForNextRead = (page, previous) =>
  page.waitForFunction(
    (count) => window.virtualModeQa.snapshots > count,
    previous,
  );

async function assertNoUnexpected(page) {
  assert.deepEqual(
    await page.evaluate(() => window.virtualModeQa.unexpected),
    [],
  );
}

test("virtual PREP is confirmed only by a separate snapshot, not by ACK or double input", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);

  await mode(page, "PREP").click();
  await waitForRequest(page, 1);
  // dispatchEvent deliberately tries the event handler even if the UI disabled it.
  await mode(page, "PREP").dispatchEvent("click");
  await waitForMode(page, "DAMP");
  assert.deepEqual(await sent(page), [
    {
      sessionId: "test-simulator-a",
      request: {
        type: "setBodyMode",
        id: "blue-1",
        mode: "PREP",
        matchEpoch: 5,
        expectedGeneration: 11,
        expectedBodyModeRevision: 2,
      },
    },
  ]);

  const beforeAck = await reads(page);
  await page.evaluate(() => window.virtualModeQa.pending[0].ack());
  await waitForNextRead(page, beforeAck);
  await waitForMode(page, "DAMP");
  assert.equal(await mode(page, "PREP").getAttribute("aria-pressed"), "false");

  const beforeReplay = await reads(page);
  await page.evaluate(() => {
    window.virtualModeQa.replay = { mode: "PREP", revision: 1 };
  });
  await waitForNextRead(page, beforeReplay + 1);
  assert.equal(await current(page).innerText(), "Режим: DAMP");

  // A paused simulator can send a new read of the state at the same clock tick.
  await page.evaluate(() => {
    delete window.virtualModeQa.replay;
    window.virtualModeQa.bodyMode = "PREP";
    window.virtualModeQa.revision += 1;
  });
  await waitForMode(page, "PREP");
  assert.equal(await mode(page, "PREP").getAttribute("aria-pressed"), "true");
  await result(page)
    .filter({ hasText: /PREP.*подтвержд/i })
    .waitFor();
  assert.equal((await sent(page)).length, 1);
  await assertNoUnexpected(page);
});

test("DAMP blocks WALK and rejection of PREP keeps the last reported virtual mode", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);
  assert.equal(await mode(page, "WALK").getAttribute("aria-disabled"), "true");
  await mode(page, "WALK").dispatchEvent("click");
  await result(page)
    .filter({ hasText: /WALK|переход|недоступ/i })
    .waitFor();
  assert.deepEqual(await sent(page), []);

  await mode(page, "PREP").click();
  await waitForRequest(page, 1);
  await page.evaluate(() => window.virtualModeQa.pending[0].refuse());
  await result(page)
    .filter({ hasText: /Сначала сбрось позу.*Поле/i })
    .waitFor();
  await waitForMode(page, "DAMP");
  assert.equal(await mode(page, "PREP").getAttribute("aria-disabled"), "false");
  assert.equal((await sent(page)).length, 1);
  await assertNoUnexpected(page);
});

test("ending a match invalidates a delayed ACK; a new match cannot inherit or replay it", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);
  await mode(page, "PREP").click();
  await waitForRequest(page, 1);

  await page.locator("#simulator-stop").click();
  await page.locator("html[data-simulator]").waitFor({ state: "detached" });
  await page.evaluate(() => {
    window.virtualModeQa.sessionId = "test-simulator-b";
    window.virtualModeQa.matchEpoch = 8;
    window.virtualModeQa.generation = 21;
    window.virtualModeQa.playerEpoch = 12;
    window.virtualModeQa.time = 0;
  });
  await startSimulator(page);
  const previous = await reads(page);
  await page.evaluate(() => window.virtualModeQa.pending[0].ack());
  await waitForNextRead(page, previous);
  await waitForMode(page, "DAMP");
  assert.equal((await sent(page)).length, 1);

  await mode(page, "PREP").click();
  await waitForRequest(page, 2);
  assert.deepEqual((await sent(page))[1], {
    sessionId: "test-simulator-b",
    request: {
      type: "setBodyMode",
      id: "blue-1",
      mode: "PREP",
      matchEpoch: 8,
      expectedGeneration: 21,
      expectedBodyModeRevision: 2,
    },
  });
  await assertNoUnexpected(page);
});

test("a physical profile cannot send virtual body mode commands even when status claims a running simulator", async (t) => {
  const page = await createPage(t);
  await page.evaluate(() => (window.virtualModeQa.phase = "running"));
  await openSources(page);
  await page.locator('[data-k1-profile-id="physical"]').click();
  await page.locator('#k1-profile-form button[type="submit"]').click();
  await page.locator(panel + '[data-source="read-only"]').waitFor();
  await mode(page, "PREP").dispatchEvent("click");
  await result(page)
    .filter({ hasText: /только на чтение/i })
    .waitFor();
  assert.deepEqual(await sent(page), []);
  await assertNoUnexpected(page);
});

for (const change of ["match-reset", "robot-replaced"])
  test("a pending body-mode request is discarded on " + change, async (t) => {
    const page = await createPage(t);
    await startSimulator(page);
    await mode(page, "PREP").click();
    await waitForRequest(page, 1);

    // Keep the worker's session ID, and change exactly one identity boundary.
    const expected = await page.evaluate((change) => {
      const qa = window.virtualModeQa;
      if (change === "match-reset") {
        qa.matchEpoch += 1;
      } else {
        qa.generation += 1;
        qa.playerEpoch += 1;
      }
      qa.time = 0;
      qa.bodyMode = "WALK";
      qa.revision = 0;
      return {
        sessionId: qa.sessionId,
        request: {
          type: "setBodyMode",
          id: "blue-1",
          mode: "DAMP",
          matchEpoch: qa.matchEpoch,
          expectedGeneration: qa.generation,
          expectedBodyModeRevision: qa.revision,
        },
      };
    }, change);
    await waitForMode(page, "WALK");
    const previous = await reads(page);
    await page.evaluate(() => window.virtualModeQa.pending[0].ack());
    await waitForNextRead(page, previous);
    await waitForMode(page, "WALK");
    assert.equal((await sent(page)).length, 1);
    assert.doesNotMatch(await result(page).innerText(), /PREP.*подтвержд/i);

    await mode(page, "DAMP").click();
    await waitForRequest(page, 2);
    assert.deepEqual((await sent(page))[1], expected);
    await assertNoUnexpected(page);
  });

test("a later revision does not retroactively confirm the request, even if its mode matches", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);
  await mode(page, "PREP").click();
  await waitForRequest(page, 1);
  await page.evaluate(() => {
    const qa = window.virtualModeQa;
    qa.bodyMode = "PREP";
    qa.revision += 3;
    qa.pending[0].ack();
  });
  await waitForMode(page, "PREP");
  await result(page)
    .filter({ hasText: /изменился|не повторена/i })
    .waitFor();
  assert.doesNotMatch(await result(page).innerText(), /PREP.*подтвержд/i);
  assert.equal((await sent(page)).length, 1);
  await assertNoUnexpected(page);
});

test("missing acknowledgement times out without retry; a late ACK does not rewrite status", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);
  await mode(page, "PREP").click();
  await waitForRequest(page, 1);
  await result(page)
    .filter({
      hasText: /не удалось подтвердить режим PREP.*Команда не повторена/i,
    })
    .waitFor();
  await waitForMode(page, "DAMP");
  const previous = await reads(page);
  await page.evaluate(() => window.virtualModeQa.pending[0].ack());
  await waitForNextRead(page, previous);
  assert.match(
    await result(page).innerText(),
    /не удалось подтвердить режим PREP/i,
  );
  assert.equal(await current(page).innerText(), "Режим: DAMP");
  assert.equal((await sent(page)).length, 1);
  await assertNoUnexpected(page);
});

test("ACK followed by loss of world reads never confirms PREP or retries the edit", async (t) => {
  const page = await createPage(t);
  await startSimulator(page);
  await mode(page, "PREP").click();
  await waitForRequest(page, 1);
  await page.evaluate(() => {
    const qa = window.virtualModeQa;
    qa.dropWorldReads = true;
    qa.pending[0].ack();
  });
  await page.waitForFunction(() => window.virtualModeQa.droppedWorldReads > 0);
  await waitForMode(page, "нет данных");
  assert.equal(await mode(page, "PREP").getAttribute("aria-pressed"), "false");
  await result(page)
    .filter({
      hasText: /не удалось подтвердить режим PREP.*Команда не повторена/i,
    })
    .waitFor();
  assert.equal((await sent(page)).length, 1);

  await page.evaluate(() => (window.virtualModeQa.dropWorldReads = false));
  await waitForMode(page, "DAMP");
  assert.equal(await mode(page, "PREP").getAttribute("aria-pressed"), "false");
  assert.doesNotMatch(await result(page).innerText(), /PREP.*подтвержд/i);
  assert.equal((await sent(page)).length, 1);
  await assertNoUnexpected(page);
});

for (const timing of ["before ACK", "after ACK"])
  test(
    "reader loss " +
      timing +
      " invalidates a transition and requires a fresh manual edit after recovery",
    async (t) => {
      const page = await createPage(t);
      await startSimulator(page);
      await mode(page, "PREP").click();
      await waitForRequest(page, 1);
      if (timing === "after ACK") {
        // The old worker has a possible PREP report in flight, not yet delivered.
        await page.evaluate(() => {
          const qa = window.virtualModeQa;
          qa.holdWorldSession = qa.sessionId;
          qa.pending[0].ack();
        });
        await page.waitForFunction(
          () => window.virtualModeQa.heldWorldReads.length > 0,
        );
      }
      await page.evaluate(() => (window.virtualModeQa.readerLost = true));
      await page.locator("html[data-simulator]").waitFor({ state: "detached" });
      await page.waitForFunction(() => {
        const qa = window.virtualModeQa;
        return qa.stops === 1 && qa.source === "";
      });
      await waitForMode(page, "нет данных");
      assert.equal(
        await mode(page, "PREP").getAttribute("aria-disabled"),
        "true",
      );
      assert.equal((await sent(page)).length, 1);

      // Only the session ID changes. A new worker may reuse counters and slot IDs.
      await page.evaluate(() => {
        const qa = window.virtualModeQa;
        qa.readerLost = false;
        qa.sessionId = "test-simulator-recovered";
      });
      await startSimulator(page);
      const previous = await reads(page);
      await page.evaluate((timing) => {
        const qa = window.virtualModeQa;
        if (timing === "before ACK") qa.pending[0].ack();
        else for (const deliver of qa.heldWorldReads) deliver();
      }, timing);
      await waitForNextRead(page, previous);
      assert.equal(await current(page).innerText(), "Режим: DAMP");
      assert.doesNotMatch(await result(page).innerText(), /PREP.*подтвержд/i);
      assert.equal((await sent(page)).length, 1);
      assert.equal(await page.evaluate(() => window.virtualModeQa.starts), 2);

      await mode(page, "PREP").click();
      await waitForRequest(page, 2);
      assert.deepEqual((await sent(page))[1], {
        sessionId: "test-simulator-recovered",
        request: {
          type: "setBodyMode",
          id: "blue-1",
          mode: "PREP",
          matchEpoch: 5,
          expectedGeneration: 11,
          expectedBodyModeRevision: 2,
        },
      });
      await assertNoUnexpected(page);
    },
  );
