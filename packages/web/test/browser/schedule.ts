// Built Web, Chromium and a private daemon. The default trace is the bundled synthetic example.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    "passed: local round trip, timeline selection and zoom, run search, invalid version recovery, mobile width, no uploads",
  );
} finally {
  console.log(`artifacts: ${output}`);
  await browser.close();
  await daemon.stop();
}
