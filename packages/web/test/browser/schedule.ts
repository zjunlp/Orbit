// Built Web, Chromium and a private daemon. The default trace is the bundled synthetic example.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";
import { example } from "../../src/pages/schedule/example.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-schedule-browser-"));
const browser = await chromium.launch({
  executablePath: process.env.ORBIT_CHROMIUM_PATH,
  args: ["--no-sandbox"],
});
const daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(output, "home") }), { port: 0 });
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
const desktop = { width: 1600, height: 1000 };
const page = await browser.newPage({ viewport: desktop });
page.setDefaultTimeout(15000);
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route(/^https?:/, (route) => {
  const request = route.request();
  if (new URL(request.url()).origin !== daemon.url || request.method() !== "GET") {
    errors.push("Unexpected upload or external request");
    return route.abort();
  }
  return route.continue();
});
const button = (name: string) => page.getByRole("button", { name, exact: true });
const capture = (name: string) => page.screenshot({ path: join(output, `${name}.png`) });
const canvas = page.locator('canvas[aria-label="Schedule timeline"]');
const file = page.getByLabel("Schedule file", { exact: true });
const windowSize = page.locator(".sc-window");
try {
  const { code } = await client.loginCode();
  await page.goto(`${daemon.url}/login?code=${encodeURIComponent(code)}&next=%2Fschedule`);
  await button("Open example").click();
  await canvas.waitFor();
  const event = page.waitForEvent("download");
  await button("Download").click();
  const path = join(output, "example.schedule.json");
  await (await event).saveAs(path);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), example());

  await page.reload();
  const pick = page.waitForEvent("filechooser");
  await button("Open JSON").click();
  await (await pick).setFiles(path);
  await canvas.waitFor();
  await capture("example");
  const full = await windowSize.innerText();
  await canvas.scrollIntoViewIfNeeded();
  const bounds = await canvas.boundingBox();
  assert(bounds);
  const first = await page.locator(".sc-left").getByText("Slot 01", { exact: true }).boundingBox();
  assert(first);
  const y = first.y + first.height / 2 - bounds.y;
  await canvas.click({ position: { x: bounds.width * 0.24, y } });
  await page.locator(".si-meta").getByText("Task A", { exact: true }).waitFor();
  await page.locator(".si-related").click();
  await page.locator(".si-meta").getByText("A-v", { exact: true }).waitFor();
  if (await button("Fit").isEnabled()) await button("Fit").click();
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  assert(box);
  await page.mouse.move(box.x + box.width * 0.3, box.y + y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + y, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(
    (text) => document.querySelector<HTMLElement>(".sc-window")?.innerText !== text,
    full,
  );
  assert.notEqual(await windowSize.innerText(), full);
  await capture("zoom");
  await button("Fit").click();
  assert.equal(await windowSize.innerText(), full);

  await page.locator(".sc-longest").click();
  assert.equal(await windowSize.innerText(), "22 s");
  const pinned = await page.locator(".sc-stats").innerText();
  await page.locator(".si-result").first().click();
  await page.getByText("Wait so far", { exact: false }).first().waitFor();
  assert.equal(await page.locator(".sc-stats").innerText(), pinned);
  assert.equal(await windowSize.innerText(), "22 s");
  await button("Fit").click();
  await button("Compact slots").click();
  await button("Expand slots").click();
  await button("Limits").click();
  await page.locator('input[name="capacity"]').fill("6");
  await button("Apply").click();
  assert.match(await page.locator(".sc-stats").innerText(), /\/ 6/);
  await page.locator(".si-modes").getByRole("button", { name: "All", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search runs" }).fill("trial-B");
  const results = page.locator(".si-result");
  await results.first().waitFor();
  assert.equal(await results.count(), 2);
  await results.first().press("Enter");
  await page.locator(".si-meta").getByText("Task B", { exact: true }).waitFor();
  await file.setInputFiles({
    name: "invalid.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ ...example(), version: 99 })),
  });
  await page
    .getByRole("alert")
    .filter({ hasText: /version/i })
    .waitFor();
  assert(await canvas.isVisible());
  assert.equal(await results.count(), 2);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(await page.locator(".sc-page").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await capture("mobile");

  await page.setViewportSize(desktop);
  const timed = {
    format: "orbit.schedule",
    version: 2,
    title: "Timing fixture",
    startMs: 0,
    endMs: 2000,
    runs: [
      {
        id: "timed",
        phase: "solve",
        submittedMs: 0,
        leasedMs: 0,
        releasedMs: 2000,
        spans: [{ kind: "solve", startMs: 0, endMs: 2000 }],
        timing: "complete",
        calls: [
          {
            kind: "model",
            callId: "a".repeat(32),
            startMs: 100,
            endMs: 170,
            durationMs: 70.3,
            outcome: "ok",
            gatewayMs: 66,
          },
          {
            kind: "tool",
            callId: "b".repeat(32),
            startMs: 250,
            endMs: 250,
            durationMs: 0.34,
            outcome: "ok",
          },
        ],
      },
    ],
  };
  await file.setInputFiles({
    name: "timed.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(timed)),
  });
  await page.getByText("Timing fixture", { exact: true }).first().waitFor();
  await page.locator(".si-modes").getByRole("button", { name: "All", exact: true }).click();
  await results.filter({ hasText: "timed" }).first().click();
  const totals = page.locator(".si-calls");
  assert.match(await totals.innerText(), /66 ms across 1\/1 calls/);
  for (const [i, ms] of [70.3, 0.34].entries()) {
    const filter = totals.locator("button").nth(i);
    assert.match(await filter.innerText(), new RegExp(String(ms)));
    await filter.click();
    const stages = page.locator(".si-stage");
    assert.equal(await stages.count(), 1);
    assert((await stages.first().getAttribute("title"))?.includes(`${ms} ms`));
    await stages.first().click();
    assert.notEqual(await windowSize.innerText(), "2 s");
    await filter.click();
    await button("Fit").click();
  }

  const measured = {
    ...timed,
    version: 3,
    title: "Scheduling fixture",
    runs: ["GPU0", "GPU2"].map((endpoint, i) => ({
      id: `r-${endpoint}`,
      phase: "solve",
      submittedMs: 0,
      leasedMs: 100,
      releasedMs: 2000,
      spans: [{ kind: "solve", startMs: 100, endMs: 2000 }],
      waits: [{ reason: "starting", startMs: 0, endMs: 100 }],
      benchmark: i ? "TB" : "SWE",
      round: i,
      method: i ? "OPRO" : "DGM",
      policy: "FIFO",
      result: i ? "invalid" : "succeeded",
      timing: i ? "partial" : "complete",
      calls: [
        {
          kind: "model",
          callId: "a".repeat(32),
          startMs: 125,
          endMs: 525,
          durationMs: 400,
          outcome: "ok",
          gatewayMs: 378,
          endpoint,
          ttftMs: 100,
        },
        {
          kind: "tool",
          callId: "b".repeat(32),
          startMs: 320,
          endMs: 825,
          durationMs: 505,
          outcome: "ok",
        },
        {
          kind: "backoff",
          callId: "c".repeat(32),
          startMs: 825,
          endMs: 900,
          durationMs: 75,
          outcome: "ok",
        },
      ],
      ...(i ? { pending: [{ kind: "model", startMs: 1200, callId: "d".repeat(32) }] } : {}),
    })),
  };
  await file.setInputFiles({
    name: "timed.json.gz",
    mimeType: "application/gzip",
    buffer: gzipSync(JSON.stringify(measured)),
  });
  await page.getByText(measured.title, { exact: true }).first().waitFor();
  await button("Window analysis").click();
  const analysis = page.locator(".sc-analysis");
  assert.match(await analysis.innerText(), /2\/2 requests/);
  const starting = analysis.getByRole("row", { name: /Starting limit/ });
  assert.deepEqual(await starting.locator("td").allTextContents(), [
    "2",
    "200 ms",
    "100 ms",
    "100 ms",
  ]);
  await button("Filters").click();
  await page.getByLabel("Filter by endpoint").selectOption("GPU2");
  await page.getByLabel("Filter by round").selectOption("1");
  assert.match(await analysis.innerText(), /1\/1 requests/);
  assert.match(await analysis.innerText(), /1 interrupted/);
  assert.doesNotMatch(await analysis.innerText(), /GPU0/);
  await page.locator(".si-modes").getByRole("button", { name: "All", exact: true }).click();
  assert.equal(await results.count(), 1);
  await results.first().click();
  assert.match(await page.locator(".si-pending").innerText(), /Interrupted/);
  await page.getByText(/Some calls overlap/).waitFor();
  assert.match(await totals.innerText(), /Retry backoff/);
  await canvas.scrollIntoViewIfNeeded();
  const region = await canvas.boundingBox();
  const slot = await page.locator(".sc-left").getByText("Slot 01", { exact: true }).boundingBox();
  assert(region && slot);
  await canvas.hover({
    position: { x: region.width * 0.35, y: slot.y + slot.height / 2 - region.y },
  });
  await page.locator(".sc-tip").filter({ hasText: "505 ms" }).waitFor();
  const saved = page.waitForEvent("download");
  await button("Gzip").click();
  const gz = await saved;
  assert.match(gz.suggestedFilename(), /\.json\.gz$/);
  const compressed = join(output, "roundtrip.json.gz");
  await gz.saveAs(compressed);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(compressed)).toString()), measured);
  await button("Show all runs").click();
  await page.locator(".si-meta").getByText("r-GPU2", { exact: true }).waitFor();
  await page.reload();
  await file.setInputFiles(compressed);
  await page.getByText(measured.title, { exact: true }).first().waitFor();
  await file.setInputFiles({
    name: "broken.json.gz",
    mimeType: "application/gzip",
    buffer: Buffer.from([31, 139, 8]),
  });
  await page.getByRole("alert").filter({ hasText: /gzip/ }).waitFor();
  assert(await canvas.isVisible());

  const batches = {
    format: "orbit.schedule",
    version: 3,
    title: "Large batch history",
    startMs: 0,
    endMs: 2_000_000,
    runs: Array.from({ length: 20_000 }, (_, i) => ({
      id: `run-${i}`,
      phase: "solve",
      benchmark: i % 2 ? "odd" : "even",
      batch: `批次-${i}`,
      round: Math.floor(i / 20),
      submittedMs: i * 100,
      leasedMs: i * 100,
      releasedMs: (i + 1) * 100,
      spans: [{ kind: "solve", startMs: i * 100, endMs: (i + 1) * 100 }],
    })),
  };
  await file.setInputFiles({
    name: "large.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(batches)),
  });
  await page.getByText(batches.title, { exact: true }).first().waitFor();
  await button("Filters").click();
  const batch = page.getByRole("combobox", { name: "Filter by batch" });
  const choices = page.getByRole("listbox", { name: "Batch" });
  assert.equal(await page.locator(".sc-filters option").count(), 3);
  await batch.click();
  await choices.getByRole("option").first().waitFor();
  assert((await choices.getByRole("option").count()) < 24);
  await batch.fill("批次-19999");
  await batch.press("Enter");
  await page.getByText("1/20000 runs", { exact: true }).waitFor();
  assert.equal(await batch.inputValue(), "批次-19999");
  await batch.click();
  await choices.getByRole("option", { selected: true, name: "批次-19999" }).waitFor();
  await batch.fill("unmatched");
  await page.getByRole("status").filter({ hasText: "No matching options" }).waitFor();
  await batch.press("Enter");
  await batch.press("Escape");
  assert.equal(await batch.inputValue(), "批次-19999");
  await page.getByLabel("Filter by benchmark").selectOption("even");
  await page.getByText("0/20000 runs", { exact: true }).waitFor();
  assert.equal(await batch.inputValue(), "批次-19999");
  await button("Clear filters").click();
  assert.equal(await batch.inputValue(), "");
  await page.setViewportSize({ width: 320, height: 650 });
  await batch.click();
  await batch.press("End");
  await choices.getByRole("option", { name: "批次-19999" }).waitFor();
  assert(
    await batch.evaluate((input) => {
      const active = document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
      const box = active?.getBoundingClientRect();
      return (
        active?.textContent === "批次-19999" &&
        box &&
        box.top >= 0 &&
        box.bottom <= innerHeight &&
        box.left >= 0 &&
        box.right <= innerWidth
      );
    }),
  );
  await capture("mobile-batches");
  await batch.press("ArrowUp");
  await batch.press("Enter");
  assert.equal(await batch.inputValue(), "批次-19998");
  await button("Show all runs").click();
  assert.equal(await batch.inputValue(), "");
  await page.setViewportSize(desktop);

  if (process.env.ORBIT_SCHEDULE_FILE) {
    await page.setViewportSize(desktop);
    await page.reload();
    await file.setInputFiles(process.env.ORBIT_SCHEDULE_FILE);
    await canvas.waitFor();
    await capture("local");
    if (process.env.ORBIT_SCHEDULE_JUMP) {
      await page
        .getByLabel("Jump to time")
        .fill(process.env.ORBIT_SCHEDULE_JUMP.replace(/\.000$/, ""));
      await button("Jump").click();
      for (let i = 0; i < 3; i++) await button("Zoom in").click();
      await capture("jump");
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(await client.list(), []);
  assert.deepEqual(await client.benchJobs(), []);
  console.log(
    "passed: local round trip, timeline selection and zoom, run search, invalid version recovery, mobile width, v2 call filters, v3 gzip round trip, filters, overlap, windows, pending, 20,000 batches, no uploads",
  );
} finally {
  console.log(`artifacts: ${output}`);
  await browser.close();
  await daemon.stop();
}
