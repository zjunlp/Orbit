// Chromium with synthetic Run, folder and evaluation data. No daemon or task execution.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-runs-ui-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "vite-cache"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
const errors: string[] = [];
page.setDefaultTimeout(7000);
page.on("pageerror", (e) => errors.push(e.message));
const { job } = conversationJob();
job.spec.name = "Patch validation";
job.spec.benchmark = "swe-bench";
const data = [
  ["step-11", "Patch sampling", "running"],
  ["step-10", "Review patches", "queued"],
  ["solve-many-turns", "Collect results", "succeeded"],
  ["solve-single-turn", "Recheck results", "failed"],
  ["trial-1", "Sweep A", "succeeded"],
  ["trial-2", "Sweep B", "failed"],
  ["setup-3", "Prepare training environment", "starting"],
  ["setup-2", "Download weights", "cancelled"],
  ["setup-1", "Reset staging environment", "lost"],
  ["task-3", "Replica calibration", "failed"],
  ["task-2", "Build training index", "succeeded"],
  ["task-1", "Evaluate environment", "succeeded"],
] as const;
const runs = data.map(([id, name, state], i) => {
  const base = conversationRun(id);
  const done = !["running", "queued", "starting"].includes(state);
  const created = Date.now() - (i + 1) * 900000;
  return {
    ...base,
    id,
    state,
    folder: i < 4 ? "validation" : "",
    note: "",
    cleanup: done ? "done" : "pending",
    createdAt: new Date(created).toISOString(),
    startedAt: ["queued", "starting"].includes(state)
      ? null
      : new Date(created + 5000).toISOString(),
    endedAt: done ? new Date(created + 350000).toISOString() : null,
    reason: state === "queued" ? "Waiting for GPU capacity" : null,
    spec: {
      ...base.spec,
      name,
      group: id.startsWith("solve-")
        ? `bench-${job.id}`
        : id.startsWith("trial-")
          ? "Policy sweep"
          : null,
      resources: { gpus: i % 2, cpus: 12, memGB: 32 },
      params: { seed: i + 1 },
    },
  };
});
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
  if (route.request().method() === "GET") {
    if (path === "/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/health") return route.fulfill({ json: { ok: true } });
    if (path === "/folders")
      return route.fulfill({
        json: { folders: [{ path: "validation", runs: 4, active: 2, jobs: 1, sizeBytes: 0 }] },
      });
    if (path === "/runs") return route.fulfill({ json: { runs, next: null } });
    if (path === "/bench/jobs")
      return route.fulfill({
        json: {
          jobs: [
            {
              ...job,
              summary: [
                {
                  method: "reference",
                  trials: 2,
                  valid: 2,
                  pending: 0,
                  unknown: 0,
                  invalid: 0,
                  metrics: {},
                },
              ],
            },
          ],
        },
      });
    if (path === `/bench/jobs/${job.id}`) return route.fulfill({ json: conversationJob() });
  }
  errors.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected request" } });
});
console.log(output);
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  await page.getByRole("link", { name: "Patch validation" }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1280, 1440, 1680, 1040]) {
    await page.setViewportSize({ width, height: 850 });
    await page.screenshot({ path: join(output, `runs-${width}.png`) });
    assert(
      await page
        .locator(".runs-table td:has(.run-resources):visible")
        .evaluateAll((cells) => cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1)),
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(
      await page
        .locator(".runs-table tbody tr")
        .first()
        .evaluate((row) => row.clientHeight < 65),
    );
    assert(
      await page
        .getByText("Policy sweep", { exact: true })
        .evaluate((name) => name.clientWidth >= name.scrollWidth - 1),
    );
  }
  await page.setViewportSize({ width: 1440, height: 850 });
  const states = page.locator(".runs-controls .filters");
  const search = page.getByRole("searchbox", { name: "Search runs" });
  await page.getByRole("button", { name: "Standalone", exact: true }).click();
  await states.getByRole("button", { name: /All 10/ }).waitFor();
  await states.getByRole("button", { name: "Running 1" }).click();
  await page.getByRole("button", { name: "Evaluations", exact: true }).click();
  await states.getByRole("button", { name: "Running 0", pressed: true }).waitFor();
  await page.getByRole("button", { name: "Reset filters" }).click();
  await search.fill("Patch validation");
  await states.getByRole("button", { name: "All 2" }).waitFor();
  await search.clear();
  await page.getByText("Policy sweep", { exact: true }).click();
  await page.getByLabel("Select Sweep A").check();
  assert(
    await page
      .getByLabel("Select group Policy sweep")
      .evaluate((input: HTMLInputElement) => input.indeterminate),
  );
  await search.fill("Patch sampling");
  await page
    .locator(".selbar")
    .getByText(/1 hidden/)
    .waitFor();
  await page.getByRole("button", { name: "Clear run selection" }).click();
  await page.locator(".selbar").waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await server.close();
}
