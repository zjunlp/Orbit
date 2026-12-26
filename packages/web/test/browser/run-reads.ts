// Real Chromium with explicit API/SSE fixtures; no experiment execution or real cancellation.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BenchJobDetail, type Run, RunUsage } from "@zjunlp/orbit/contracts";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { assignSolveBatches } from "../../../orbit/src/bench/batches.ts";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent as send } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-run-reads-browser-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "vite-cache"),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const checks: string[] = [];
const running = (id: string): Run => ({
  ...conversationRun(id),
  state: "running",
  cleanup: "pending",
  endedAt: null,
  exitCode: null,
});
const flush = (page: Page) => page.waitForTimeout(250);

async function check(
  name: string,
  execute: (fixture: {
    page: Page;
    list: Run[];
    records: Map<string, Run>;
    jobs: Map<string, BenchJobDetail>;
    failures: Map<string, number>;
    reads: Map<string, number>;
    hold: (path: string) => { observed: Promise<void>; release: () => void };
  }) => Promise<void>,
) {
  if (process.env.ORBIT_RUN_READ_CASE && process.env.ORBIT_RUN_READ_CASE !== name) return;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(installRunStream);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const list: Run[] = [];
  const records = new Map<string, Run>();
  const jobs = new Map<string, BenchJobDetail>();
  const failures = new Map<string, number>();
  const reads = new Map<string, number>();
  const errors: string[] = [];
  const unexpected: string[] = [];
  const gates = new Map<
    string,
    { promise: Promise<void>; entered: () => void; release: () => void }
  >();
  const hold = (path: string) => {
    const gate = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const release = () => {
      gates.delete(path);
      gate.resolve();
    };
    gates.set(path, { promise: gate.promise, entered: observed.resolve, release });
    return {
      get observed() {
        const timer = setTimeout(
          () => observed.reject(new Error(`Missing request for ${path}`)),
          10_000,
        );
        return observed.promise.finally(() => clearTimeout(timer));
      },
      release,
    };
  };
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const match = path.match(/^\/api\/v1\/runs\/([^/]+)(?:\/(cancel|note))?$/);
    if (match) {
      const id = decodeURIComponent(match[1] as string);
      if (match[2] === "note") {
        assert.equal(req.method(), "PUT");
        assert.equal(req.postDataJSON().replacement, records.get(id)?.note);
        assert.equal(typeof req.postDataJSON().expected, "string");
      }
      if (!match[2]) reads.set(id, (reads.get(id) ?? 0) + 1);
      const value = records.get(id);
      const status = failures.get(id) ?? (value ? 200 : 404);
      const reply =
        status === 200
          ? structuredClone(value)
          : {
              error: status === 404 ? "Synthetic Run not found" : "Synthetic Run read unavailable",
            };
      const gate = gates.get(path);
      if (gate) {
        gate.entered();
        await gate.promise;
      }
      return route.fulfill({ status, json: reply });
    }
    if (req.method() !== "GET") unexpected.push(`${req.method()} ${path}`);
    if (path.startsWith("/api/v1/bench/jobs/") && jobs.has(path.split("/").at(-1) ?? ""))
      return route.fulfill({ json: jobs.get(path.split("/").at(-1) ?? "") });
    if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
    if (path === "/api/v1/runs")
      return failures.has(path)
        ? route.fulfill({ status: failures.get(path), json: { error: "Synthetic list failure" } })
        : route.fulfill({ json: { runs: list, next: null } });
    if (name === "queue-diagnostics" || name === "overview-read-recovery") {
      if (path === "/api/v1/agents/catalog") return route.fulfill({ json: { agents: [] } });
      if (path === "/api/v1/bench/catalog")
        return route.fulfill({ json: { entries: [], supported: [] } });
      if (path === "/api/v1/methods") return route.fulfill({ json: { methods: [] } });
      if (path === "/api/v1/bench/jobs") return route.fulfill({ json: { jobs: [], next: null } });
    }
    if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
    if (path.endsWith("/artifacts"))
      return route.fulfill({ json: { files: [], truncated: false } });
    if (path.endsWith("/metrics"))
      return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
    if (path.endsWith("/logs"))
      return route.fulfill({ json: { text: "", offset: 0, next: 0, size: 0, eof: true } });
    unexpected.push(`${req.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
  });
  try {
    await execute({ page, list, records, jobs, failures, reads, hold });
    assert.deepEqual(errors, []);
    assert.deepEqual(unexpected, []);
    checks.push(name);
    console.log(`passed: ${name}`);
  } catch (error) {
    await writeFile(
      join(output, "failure.json"),
      JSON.stringify({ name, error: String(error), errors, unexpected, checks }, null, 2),
    );
    await page
      .screenshot({ path: join(output, "failure.png"), fullPage: true })
      .catch(() => undefined);
    throw error;
  } finally {
    for (const gate of gates.values()) gate.release();
    await context.close();
  }
}

try {
  await check("run-event-pages", async ({ page, list, records }) => {
    const run = conversationRun("event-pages");
    list.push(run);
    records.set(run.id, run);
    const event = (i: number, kind: string) => ({
      seq: 7 * (i + 1),
      runId: run.id,
      at: run.createdAt,
      kind,
      message: `Record ${i + 1}`,
    });
    const history = Array.from({ length: 10058 }, (_, i) =>
      event(i, i < 57 ? "running" : i === 10057 ? "note" : "resource_sample"),
    );
    const offsets: number[] = [];
    const cursors: number[] = [];
    const anchors: number[] = [];
    let broken = true;
    let legacy = false;
    await page.route(`**/api/v1/runs/${run.id}/events*`, async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const after = Number(query.get("after"));
      const offset = Number(query.get("offset"));
      const limit = Number(query.get("limit"));
      const through = Number(query.get("through")) || history.at(-1)?.seq || 0;
      assert.equal(limit, 50);
      const all = history.filter((item) => item.seq > after && item.seq <= through);
      const events = all.slice(offset, offset + limit);
      const next = all.length > offset + limit ? events.at(-1)?.seq : null;
      if (query.get("view") === "review") {
        cursors.push(after);
        const steps = all.filter((item) => item.kind !== "resource_sample" && item.kind !== "note");
        const review = {
          total: all.length,
          stepCount: steps.length,
          steps: steps.slice(-limit),
          samples: all.filter((item) => item.kind === "resource_sample").length,
        };
        return route.fulfill({ json: { events, next, through, review } });
      }
      assert(query.has("through"));
      offsets.push(offset);
      anchors.push(after);
      if (legacy) return route.fulfill({ json: { events: all } });
      if (broken) return route.fulfill({ status: 503, json: { error: "Page unavailable" } });
      return route.fulfill({ json: { events, next, through } });
    });
    await page.setViewportSize({ width: 320, height: 820 });
    await page.goto(`${origin}/runs/${run.id}`);
    await page.getByText("Latest 50 of 57 lifecycle events").waitFor();
    assert.match(await page.locator(".steps li").first().innerText(), /Record 8$/m);
    await page.getByText(/10,?000 resource samples/).waitFor();
    await page.getByRole("button", { name: /View all events/ }).click();
    const pager = page.getByRole("navigation", { name: "Event pages" });
    const input = pager.getByRole("spinbutton", { name: "Event page" });
    const rows = page.getByRole("region", { name: "Event records" }).locator("tbody tr");
    await rows.last().filter({ hasText: "Record 50" }).waitFor();
    assert.deepEqual(offsets, []);
    await input.fill("203");
    await input.press("Enter");
    assert.equal(await input.evaluate((el: HTMLInputElement) => el.validity.rangeOverflow), true);
    assert.deepEqual(offsets, []);
    await input.fill("202");
    await input.press("Enter");
    const failed = page.getByRole("region", { name: "event page read status" });
    await failed.getByText("Page unavailable").waitFor();
    assert(await input.evaluate((el) => document.activeElement === el));
    assert.equal(await rows.count(), 0);
    broken = false;
    await failed.getByRole("button", { name: "Retry event page" }).click();
    await rows.last().filter({ hasText: "Record 10058" }).waitFor();
    assert.equal(await rows.count(), 8);
    assert.deepEqual(offsets, [10050, 10050]);
    assert(await pager.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const refresh = page.getByRole("button", { name: "Refresh events", exact: true });
    history.push(event(10058, "running"));
    await refresh.click();
    await rows.last().filter({ hasText: "Record 10059" }).waitFor();
    assert.equal(await rows.count(), 9);
    assert.equal(cursors.at(-1), 10058 * 7);
    await pager.getByRole("button", { name: "Previous" }).click();
    await rows.last().filter({ hasText: "Record 10050" }).waitFor();
    assert.equal(await input.inputValue(), "201");
    history.push(event(10059, "note"));
    run.note = "Record 10060";
    await send(page, "run", run);
    await pager.getByText("10001–10050 of 10060 events").waitFor();
    assert.deepEqual(offsets, [10050, 10050, 10050, 10000]);
    const next = pager.getByRole("button", { name: "Next" });
    broken = true;
    await next.click();
    await failed.getByText("Page unavailable").waitFor();
    broken = false;
    await refresh.click();
    await rows.last().filter({ hasText: "Record 10060" }).waitFor();
    history.push(event(10060, "trajectory"));
    run.trajectory = {
      schema: "ATIF-v1.7",
      steps: 1,
      completeness: "complete",
      importer: { name: "fixture", version: 1 },
      digest: "synthetic",
    };
    await send(page, "run", run);
    await rows.last().filter({ hasText: "Record 10061" }).waitFor();
    assert.equal(await rows.count(), 11);
    assert.deepEqual(anchors.slice(-3), [10050 * 7, 10050 * 7, 10050 * 7]);
    assert.deepEqual(offsets.slice(-3), [0, 0, 0]);
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await page.getByText("Latest 50 of 59 lifecycle events").waitFor();
    assert.match(await page.locator(".steps li").last().innerText(), /Record 10061/);
    assert.equal(cursors.filter((seq) => seq === 0).length, 1);
    await page.getByRole("button", { name: /View all events/ }).click();
    broken = true;
    await next.click();
    await failed.getByText("Page unavailable").waitFor();
    await send(page, "error");
    await page.getByText(/Live updates disconnected/).waitFor();
    broken = false;
    await send(page, "open");
    await rows.last().filter({ hasText: "Record 100" }).waitFor();
    legacy = true;
    await next.click();
    await rows.first().filter({ hasText: "Record 101" }).waitFor();
    assert.equal(await rows.count(), 50);
    assert.deepEqual(anchors.slice(-2), [50 * 7, 100 * 7]);
  });
  await check("run-event-history", async ({ page, list, records }) => {
    const run = conversationRun("event-history");
    list.push(run);
    records.set(run.id, run);
    const event = (i: number, kind: string, message: string) => ({
      seq: 10 * (i + 1),
      at: new Date(Date.parse(run.createdAt) + i * 20_000).toISOString(),
      runId: run.id,
      kind,
      message,
    });
    const events = [
      event(0, "running", "Started synthetic task"),
      ...Array.from({ length: 4320 }, (_, i) =>
        event(i + 1, "resource_sample", JSON.stringify({ sample: i + 1, cpu: 1 })),
      ),
      event(4321, "succeeded", "Finished synthetic task"),
    ];
    const offsets: number[] = [];
    let failed = true;
    let replay = false;
    await page.route(`**/api/v1/runs/${run.id}/events*`, async (route) => {
      const after = Number(new URL(route.request().url()).searchParams.get("after"));
      offsets.push(after);
      if (failed)
        return route.fulfill({ status: 503, json: { error: "Synthetic event read failure" } });
      return route.fulfill({
        json: { events: replay ? events : events.filter((e) => e.seq > after) },
      });
    });
    await page.setViewportSize({ width: 320, height: 820 });
    await page.goto(`${origin}/runs/${run.id}`);
    const status = page.getByRole("region", { name: "events read status" });
    await status.getByText(/Synthetic event read failure/).waitFor();
    assert(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    failed = false;
    await status.getByRole("button", { name: "Retry events" }).click();
    await page.getByText(/4,?320 resource samples/).waitFor();
    const steps = page.locator(".steps li");
    assert.equal(await steps.count(), 2);
    assert.match(await steps.last().innerText(), /Finished synthetic task/);
    const beforeTab = offsets.length;
    await page.getByRole("button", { name: /View all events/ }).click();
    const pager = page.getByRole("navigation", { name: "Event pages" });
    const table = page.getByRole("region", { name: "Event records" });
    const rows = table.locator("tbody tr");
    await pager.getByText("1–50 of 4322 events").waitFor();
    await table.press("ArrowRight");
    await page.waitForFunction(
      () => (document.querySelector('[aria-label="Event records"]')?.scrollLeft ?? 0) > 0,
    );
    assert.equal(await rows.count(), 50);
    assert.equal(await rows.last().locator("td").first().innerText(), "500");
    await pager.getByRole("button", { name: "Next" }).press("Enter");
    assert.equal(await rows.first().locator("td").first().innerText(), "510");
    assert.equal(await rows.first().locator("td").last().textContent(), events[50]?.message);
    await pager.getByLabel("Event page", { exact: true }).selectOption("87");
    await pager.getByText("4301–4322 of 4322 events").waitFor();
    assert.equal(await rows.count(), 22);
    assert(await pager.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    failed = true;
    await status.getByRole("button", { name: "Refresh events" }).click();
    await status.getByText(/Showing the last loaded events/).waitFor();
    assert.match(await rows.last().innerText(), /Finished synthetic task/);
    await send(page, "error");
    await page.getByText(/Live updates disconnected/).waitFor();
    failed = false;
    events.push(event(4322, "note", "Saved during restart"));
    await send(page, "open");
    await pager.getByText("4301–4323 of 4323 events").waitFor();
    assert.equal(await status.getByRole("alert").count(), 0);
    assert.match(await rows.last().innerText(), /Saved during restart/);
    assert.equal(offsets[beforeTab], 43220);
    assert(offsets.slice(beforeTab).every((cursor) => cursor >= 43220));
    replay = true;
    events.push(event(4323, "note", "One more update"));
    await status.getByRole("button", { name: "Refresh events" }).click();
    await pager.getByText("4301–4324 of 4324 events").waitFor();
    assert.equal(offsets.at(-1), 43230);
    assert.equal(await rows.count(), 24);
    assert.match(await rows.last().innerText(), /One more update/);
    await page.getByRole("link", { name: "Overview", exact: true }).click();
    await page.getByRole("button", { name: /View all events \(4,?324\)/ }).waitFor();
    assert.equal(await steps.count(), 2);
    await status.getByRole("button", { name: "Refresh events" }).click();
    assert.equal(offsets.at(-1), 43240);
  });
  await check("overview-read-recovery", async ({ page, list, failures }) => {
    const path = "/api/v1/runs";
    failures.set(path, 503);
    await page.setViewportSize({ width: 320, height: 840 });
    await page.goto(`${origin}/overview`);
    const status = page.getByRole("region", { name: "runs read status" });
    const idle = page.getByText(/Nothing running/);
    await status.getByRole("alert").filter({ hasText: "Synthetic list failure" }).waitFor();
    assert.equal(await idle.count(), 0);
    assert(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const run = running("overview-active");
    list.push(run);
    failures.delete(path);
    await status.getByRole("button", { name: "Retry runs" }).click();
    const active = page.locator(`.overview-job-row[href="/runs/${run.id}"]`);
    await active.waitFor();
    await send(page, "error");
    await page.getByText(/Live updates disconnected/).waitFor();
    failures.set(path, 503);
    await send(page, "open");
    await status.getByText(/Showing the last loaded runs/).waitFor();
    assert(await active.isVisible());
    assert(await status.locator("time").isVisible());
    list.length = 0;
    failures.delete(path);
    await status.getByRole("button", { name: "Retry runs" }).click();
    await idle.waitFor();
    assert.equal(await status.count(), 0);
    assert.equal(await active.count(), 0);
  });
  await check("queue-diagnostics", async ({ page, list, records }) => {
    const reason = `Waiting for access to /synthetic/${"experiment".repeat(23)}/workspace.`;
    const run: Run = {
      ...running("queued-diagnostics"),
      state: "queued",
      startedAt: null,
      reason,
    };
    list.push(run);
    records.set(run.id, run);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`${origin}/runs/${run.id}`);
    const message = page.locator(".run-overview .callout .grow").filter({ hasText: reason });
    await message.waitFor();
    assert(
      await message.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "The full queue reason should wrap in the Run overview",
    );
    assert.equal(
      await message.getByRole("link", { name: "See resources" }).getAttribute("href"),
      `/resources?queue=${run.id}`,
    );
    await send(page, "run", running(run.id));
    await message.waitFor({ state: "detached" });
    await send(page, "run", { ...run, reason: null });
    await page.getByText("awaiting a scheduling decision", { exact: false }).waitFor();
    await page.goto(`${origin}/overview`);
    const active = page.locator(".overview-row-main small").filter({ hasText: reason });
    await active.waitFor();
    assert(await active.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.goto(`${origin}/runs`);
    const row = page.locator(".queue-reason").filter({ hasText: reason });
    await row.waitFor();
    const summary = row.locator("summary");
    await summary.press("Enter");
    assert(
      await summary.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      "Long queue reasons should be readable on the Runs list",
    );
    assert.equal(
      await row.getByRole("link", { name: "See resources" }).getAttribute("href"),
      `/resources?queue=${run.id}`,
    );
    await page.screenshot({ path: join(output, "queue-320.png") });
    await send(page, "run", { ...run, reason: "Waiting for a GPU" });
    await page.getByRole("link", { name: "Waiting for a GPU" }).waitFor();
    await send(page, "run", running(run.id));
    await page.locator(".queue-reason").waitFor({ state: "detached" });
  });
  await check("detail-stream", async ({ page, records, hold }) => {
    const old = running("detail-delayed");
    records.set(old.id, old);
    const pending = hold(`/api/v1/runs/${old.id}`);
    await page.goto(`${origin}/runs/${old.id}`);
    await pending.observed;
    await send(page, "run", conversationRun(old.id));
    await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
    pending.release();
    await flush(page);
    assert.equal(await page.getByRole("button", { name: "Cancel run", exact: true }).count(), 0);
    assert(await page.getByText("Finished with exit code 0", { exact: false }).isVisible());
  });
  await check("detail-deletion", async ({ page, records, hold }) => {
    const run = conversationRun(`detail-deleted-${"x".repeat(52)}`);
    records.set(run.id, run);
    const pending = hold(`/api/v1/runs/${run.id}`);
    await page.goto(`${origin}/runs/${run.id}`);
    await pending.observed;
    records.delete(run.id);
    await send(page, "deleted", { ids: [run.id] });
    pending.release();
    await page.getByRole("heading", { name: "Run not found", exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Run notes" }).count(), 0);
    await page.setViewportSize({ width: 320, height: 256 });
    await page.mouse.move(160, 150);
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => {
      const button = document.querySelector("main .empty button");
      return button && button.getBoundingClientRect().bottom <= innerHeight;
    });
    records.set(run.id, run);
    await page.getByRole("button", { name: "Retry run", exact: true }).click();
    await page.getByRole("region", { name: "Run notes" }).waitFor();
    records.delete(run.id);
    await send(page, "deleted", { ids: [run.id] });
    await page.getByRole("heading", { name: "Run not found", exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Run notes" }).count(), 0);
  });
  await check("detail-deleted-offline", async ({ page, records, hold }) => {
    const run = conversationRun("deleted-offline");
    records.set(run.id, run);
    const detail = hold(`/api/v1/runs/${run.id}`);
    const initial = page.waitForResponse("**/api/v1/runs?limit=1000");
    await page.goto(`${origin}/runs/${run.id}`);
    await detail.observed;
    await (await initial).finished();
    await send(page, "error");
    records.delete(run.id);
    const refreshed = page.waitForResponse("**/api/v1/runs?limit=1000");
    await send(page, "open");
    await (await refreshed).finished();
    await flush(page);
    detail.release();
    await page.getByRole("heading", { name: "Run not found", exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Run notes" }).count(), 0);
  });
  await check("detail-reconnect-retry", async ({ page, list, records, failures }) => {
    const run = running("completed-offline");
    records.set(run.id, run);
    list.push(run);
    await page.setViewportSize({ width: 320, height: 840 });
    await page.goto(`${origin}/runs/${run.id}`);
    const cancel = page.getByRole("button", { name: "Cancel run", exact: true });
    await cancel.waitFor();
    const status = page.getByRole("region", { name: "runs read status" });
    await send(page, "error");
    await status.getByText(/Live updates disconnected/).waitFor();
    list[0] = conversationRun(run.id);
    records.set(run.id, list[0]);
    failures.set("/api/v1/runs", 503);
    await send(page, "open");
    await status.getByRole("alert").filter({ hasText: "Synthetic list failure" }).waitFor();
    assert(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    failures.clear();
    await status.getByRole("button", { name: "Retry runs" }).click();
    await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
    assert.equal(await status.count(), 0);
    assert.equal(await cancel.count(), 0);
  });
  await check("detail-retry", async ({ page, records, failures, reads, hold }) => {
    const run = conversationRun("detail-retry");
    records.set(run.id, run);
    failures.set(run.id, 503);
    await page.goto(`${origin}/runs/${run.id}`);
    await page.getByRole("heading", { name: "Could not load run", exact: true }).waitFor();
    await page.getByText("Synthetic Run read unavailable", { exact: true }).waitFor();
    failures.delete(run.id);
    const pending = hold(`/api/v1/runs/${run.id}`);
    await page.getByRole("button", { name: "Retry run", exact: true }).click();
    await pending.observed;
    await page.getByText("Loading run", { exact: false }).waitFor();
    pending.release();
    await page.getByRole("region", { name: "Run notes" }).waitFor();
    assert.equal(reads.get(run.id), 2);
  });
  await check("compare-stream", async ({ page, list, records, hold }) => {
    const old = running("compare-delayed");
    records.set(old.id, old);
    list.push(conversationRun("compare-known"));
    const pending = hold(`/api/v1/runs/${old.id}`);
    await page.goto(`${origin}/compare?ids=compare-known,${old.id}`);
    await pending.observed;
    await send(page, "run", conversationRun(old.id));
    pending.release();
    await flush(page);
    await page.locator(`a[href="/runs/${old.id}"]`).first().click();
    await page.getByRole("region", { name: "Run notes" }).waitFor();
    assert(await page.getByText("Finished with exit code 0", { exact: false }).isVisible());
    assert.equal(await page.getByRole("button", { name: "Cancel run", exact: true }).count(), 0);
  });
  await check("compare-retry-mobile", async ({ page, list, records, failures, reads, hold }) => {
    const run = conversationRun("compare-retry");
    const missing = `missing-${"long-id-".repeat(20)}`;
    records.set(run.id, run);
    list.push(conversationRun("compare-known"));
    failures.set(run.id, 503);
    await page.goto(`${origin}/compare?ids=compare-known,${run.id},${run.id},${missing}`);
    const status = page.getByRole("region", { name: "Selected Run availability", exact: true });
    await status.getByText("Synthetic Run read unavailable", { exact: false }).waitFor();
    await status.getByText("Run not found", { exact: false }).waitFor();
    assert.equal(reads.get(run.id), 1);
    await page.locator('a[href="/runs/compare-known"]').first().waitFor();
    for (const width of [320, 390, 1024]) {
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await status.scrollIntoViewIfNeeded();
        assert(await status.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        const box = await status.boundingBox();
        assert(box && box.x >= 0 && box.x + box.width <= width + 1);
        await status.screenshot({ path: join(output, `compare-${width}-${theme}.png`) });
      }
    }
    failures.delete(run.id);
    const pending = hold(`/api/v1/runs/${run.id}`);
    await status.getByRole("button", { name: "Retry missing runs", exact: true }).click();
    await pending.observed;
    assert(
      await status
        .getByRole("button", { name: "Loading selected runs…", exact: true })
        .isDisabled(),
    );
    pending.release();
    await page.locator(`a[href="/runs/${run.id}"]`).first().waitFor();
    await status.getByText("1 selected run unavailable", { exact: true }).waitFor();
    assert.equal(reads.get(run.id), 2);
    assert.equal(reads.get("compare-known"), undefined);
    assert.equal(
      await status.getByText("Synthetic Run read unavailable", { exact: false }).count(),
      0,
    );
  });
  await check("detail-offline-actions", async ({ page, list, records, reads, hold }) => {
    const run = running("offline-actions");
    records.set(run.id, run);
    list.push(run);
    await page.goto(`${origin}/runs/${run.id}`);
    const notes = page.getByRole("region", { name: "Run notes" });
    await notes.waitFor();
    await send(page, "error");
    const refresh = page.getByRole("button", { name: "Retry runs", exact: true });
    await refresh.waitFor();
    const duringRefresh = async (action: string, reply: Run, submit: () => Promise<void>) => {
      const pending = hold(`/api/v1/runs/${run.id}/${action}`);
      records.set(run.id, reply);
      await submit();
      await pending.observed;
      const snapshot = page.waitForResponse("**/api/v1/runs?limit=1000");
      await refresh.click();
      await (await snapshot).finished();
      await flush(page);
      list[0] = reply;
      pending.release();
    };
    const before = reads.get(run.id) ?? 0;
    await notes.getByRole("button", { name: "Edit", exact: true }).click();
    const saved = { ...run, note: "Saved offline" };
    await notes.getByRole("textbox").fill(saved.note);
    await duringRefresh("note", saved, () => notes.getByRole("button", { name: "Save" }).click());
    await notes.getByRole("textbox").waitFor({ state: "hidden" });
    await notes.getByText(saved.note, { exact: true }).waitFor();
    await duringRefresh("cancel", { ...saved, stopRequested: "cancel" }, () =>
      page.getByRole("button", { name: "Cancel run", exact: true }).click(),
    );
    await page.getByRole("button", { name: "Retry cancellation", exact: true }).waitFor();
    assert.equal(reads.get(run.id), before + 2);
  });
  await check("cancel-stream", async ({ page, list, records, hold }) => {
    const run = running("cancel-delayed");
    records.set(run.id, run);
    list.push(run);
    await page.goto(`${origin}/runs/${run.id}`);
    const pending = hold(`/api/v1/runs/${run.id}/cancel`);
    await page.getByRole("button", { name: "Cancel run", exact: true }).click();
    await pending.observed;
    await send(page, "run", conversationRun(run.id));
    await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
    pending.release();
    await flush(page);
    assert.equal(await page.getByRole("button", { name: "Cancel run", exact: true }).count(), 0);
    assert(await page.getByText("Finished with exit code 0", { exact: false }).isVisible());
  });
  await check("compare-deletion", async ({ page, list, records, hold }) => {
    const run = conversationRun("compare-deleted");
    list.push(conversationRun("compare-known"));
    records.set(run.id, run);
    const pending = hold(`/api/v1/runs/${run.id}`);
    await page.goto(`${origin}/compare?ids=compare-known,${run.id}`);
    await pending.observed;
    records.delete(run.id);
    await send(page, "deleted", { ids: [run.id] });
    pending.release();
    const status = page.getByRole("region", { name: "Selected Run availability", exact: true });
    await status.getByText("Run no longer available", { exact: false }).waitFor();
    assert.equal(await page.locator(`table a[href="/runs/${run.id}"]`).count(), 0);
  });
  for (const view of ["detail", "compare"]) {
    await check(`${view}-navigation`, async ({ page, records, reads, hold }) => {
      const old = running("navigation-old");
      const next = conversationRun("navigation-new");
      records.set(old.id, old);
      records.set(next.id, next);
      const pending = hold(`/api/v1/runs/${old.id}`);
      await page.goto(
        `${origin}${view === "detail" ? `/runs/${old.id}` : `/compare?ids=${old.id}`}`,
      );
      await pending.observed;
      const change = (path: string) =>
        page.evaluate((value) => {
          history.pushState(null, "", value);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, path);
      await change(view === "detail" ? `/runs/${next.id}` : `/compare?ids=${next.id}`);
      if (view === "detail") await page.getByRole("region", { name: "Run notes" }).waitFor();
      else await page.locator(`table a[href="/runs/${next.id}"]`).first().waitFor();
      records.set(old.id, conversationRun(old.id));
      pending.release();
      await flush(page);
      await change(`/runs/${old.id}`);
      await page.getByText("Finished with exit code 0", { exact: false }).waitFor();
      assert.equal(reads.get(old.id), 2);
      assert.equal(await page.getByRole("button", { name: "Cancel run", exact: true }).count(), 0);
    });
  }
  await check("compare-limit", async ({ page, list }) => {
    const ids = Array.from({ length: 41 }, (_, i) => `batch-${String(i).padStart(2, "0")}`);
    for (const id of ids) {
      const run = conversationRun(id);
      run.spec.group = "batch";
      list.push(run);
    }
    for (const source of ["group=batch", `ids=${ids.join(",")}`]) {
      await page.goto(`${origin}/compare?${source}&base=batch-40`);
      await page.getByText(/Comparing up to 40 of 41 runs/).waitFor();
      await page.locator('table a[href="/runs/batch-40"]').first().waitFor();
      assert.equal(await page.locator('table a[href="/runs/batch-39"]').count(), 0);
      const edit = await page.getByRole("link", { name: "Edit comparison" }).getAttribute("href");
      assert(edit?.endsWith(",batch-40"));
      const baseline = page.getByRole("button", { name: "Use as baseline" }).first();
      await baseline.click();
      assert.equal(await baseline.getAttribute("aria-pressed"), "true");
      assert.equal(
        await page.getByRole("link", { name: "Edit comparison" }).getAttribute("href"),
        edit,
      );
    }
  });

  await check("compare-bounded-reads", async ({ page, records, reads, hold }) => {
    const ids = Array.from({ length: 8 }, (_, index) => `bounded-${index}`);
    const pending = ids.map((id) => {
      records.set(id, conversationRun(id));
      return hold(`/api/v1/runs/${id}`);
    });
    await page.goto(`${origin}/compare?ids=${ids.join(",")}`);
    await Promise.all(pending.slice(0, 6).map((read) => read.observed));
    assert.equal(reads.size, 6);
    pending[0]?.release();
    await pending[6]?.observed;
    assert.equal(reads.has(ids[7] as string), false);
    pending[1]?.release();
    await pending[7]?.observed;
    for (const read of pending) read.release();
    await page
      .getByRole("region", { name: "Selected Run availability", exact: true })
      .waitFor({ state: "hidden" });
    for (const id of ids) {
      await page.locator(`table a[href="/runs/${id}"]`).first().waitFor();
      assert.equal(reads.get(id), 1);
    }
  });

  await check("resource-readings", async ({ page, records, jobs }) => {
    const initial = RunUsage.parse({
      samples: 0,
      memorySamples: 0,
      gpuSamples: 0,
      peakMemGB: 0,
      peakCpus: 0,
      meanCpus: 0,
      peakGpuMemGB: null,
      oomKilled: true,
    });
    const cases = [
      {
        name: "unknown",
        usage: initial,
        text: "RAM not measured · CPU not measured · GPU memory not measured",
      },
      {
        name: "first",
        usage: { ...initial, memorySamples: 1, gpuSamples: 1, peakMemGB: 2, peakGpuMemGB: 0 },
        text: "2 GiB RAM peak · CPU not measured · 0 GiB GPU total peak",
      },
      {
        name: "zero",
        usage: { ...initial, samples: 1, memorySamples: 1, gpuSamples: 1, peakGpuMemGB: 0 },
        text: "0 GiB RAM peak · CPU 0 peak / 0 mean · 0 GiB GPU total peak",
      },
    ];
    for (const item of cases) {
      const run = conversationRun(`usage-${item.name}`);
      run.spec.resources.gpus = 1;
      run.usage = item.usage;
      run.state = "failed";
      run.exitCode = 137;
      records.set(run.id, run);
      const job = conversationJob();
      job.job.id = `job-${item.name}`;
      const trial = job.trials[0];
      assert(trial);
      trial.jobId = job.job.id;
      trial.solveRunId = run.id;
      trial.verifyRunId = null;
      if (trial.outcome) trial.outcome.review = null;
      job.trials = [trial];
      jobs.set(job.job.id, job);
      await page.goto(`${origin}/runs/${run.id}`);
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
      await page.getByText(item.text, { exact: false }).waitFor();
      await page.getByText("out of memory", { exact: true }).waitFor();
      await page.setViewportSize({ width: 320, height: 900 });
      const panel = page
        .locator("section.card")
        .filter({ has: page.locator(".card-h", { hasText: "Spec" }) });
      assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (item.name === "unknown") {
        const label = await panel.locator("dt", { hasText: "Main request" }).boundingBox();
        const value = await panel
          .locator("dt", { hasText: "Main request" })
          .locator("+ dd")
          .boundingBox();
        assert(
          label && value && value.y >= label.y + label.height && Math.abs(value.x - label.x) < 1,
        );
        await panel.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(output, "resource-unknown-mobile.png") });
      }
      await page.goto(`${origin}/bench/${job.job.id}/trials/${trial.id}?tab=config`);
      const phase = page.locator(".trial-timeline .phase").first();
      await phase.getByText(`Run use: ${item.text}`, { exact: true }).waitFor();
      assert((await phase.innerText()).includes("Out of memory"));
      assert(await phase.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      if (item.name === "zero") {
        await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
        await page.screenshot({ path: join(output, "resource-zero-trial-mobile.png") });
      }
    }
  });

  await check("shared-solve-return", async ({ page, records, jobs }) => {
    const detail = conversationJob();
    const { job, trials } = detail;
    const run = conversationRun("shared");
    job.spec.batchSize = 2;
    for (const [i, t] of trials.entries()) {
      t.seed = undefined;
      t.sampleRef = `sha256:${String(i).repeat(64)}`;
      t.solveRunId = run.id;
      t.verifyRunId = null;
      if (t.outcome) t.outcome.review = null;
    }
    assignSolveBatches(job, trials);
    const [first, second] = trials;
    assert(first?.batch && second?.outcome);
    second.outcome.evaluation = "invalid";
    second.outcome.score = null;
    run.spec.tags = {
      job: job.id,
      trial: first.id,
      phase: "solve",
      execution_batch: first.batch.plan.id,
    };
    records.set(run.id, run);
    const verify = conversationRun("separate");
    verify.spec.tags = { job: job.id, trial: second.id, phase: "verify" };
    second.verifyRunId = verify.id;
    records.set(verify.id, verify);
    jobs.set(job.id, detail);
    const url = `${origin}/bench/${job.id}/trials/${second.id}?result=invalid`;
    await page.goto(url);
    for (const id of [run.id, verify.id]) {
      await page.locator(`.trial-timeline a[href^="/runs/${id}"]`).click();
      await page.getByRole("link", { name: "← Trial" }).click();
      await page.locator(".trial-head h1").filter({ hasText: second.task }).waitFor();
      assert.equal(page.url(), url);
    }
  });

  await writeFile(join(output, "checks.json"), JSON.stringify({ checks }, null, 2));
  console.log(JSON.stringify({ output, checks }));
} finally {
  console.log(`Run read browser artifacts: ${output}`);
  await browser.close();
  await server.close();
}
