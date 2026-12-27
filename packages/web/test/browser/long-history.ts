// Chromium with a synthetic API and a controlled browser clock. No daemon or evaluation runs.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchJobDetail, BenchReportVersion } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { buildReport, summarize } from "../../../orbit/src/bench/summary.ts";
import { contentDigest } from "../../../orbit/src/lib/content-digest.ts";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const small = conversationJob();
const sample = small.trials[0];
assert(sample);
const items = Array.from({ length: 5000 }, (_, i) => {
  const item = {
    taskId: `task-${Math.floor(i / 100)}`,
    benchmarkProfile: "fixture",
    initialStateId: String(i),
    initialStateDigest: `sha256:${"a".repeat(64)}`,
    environmentSeed: 42,
    policySeed: 0,
    repetition: 0,
  };
  return { ...item, sampleId: contentDigest(item) };
});
const large = BenchJobDetail.parse({
  job: {
    ...small.job,
    id: "large",
    spec: {
      ...small.job.spec,
      seeds: undefined,
      tasks: [...new Set(items.map((item) => item.taskId))],
      samplePlan: { version: 1, items, digest: contentDigest(items) },
    },
  },
  trials: items.map((item, i) => ({
    ...sample,
    jobId: "large",
    id: `trial-${i}`,
    task: item.taskId,
    solveRunId: `solve-${i}`,
    verifyRunId: `verify-${i}`,
    seed: undefined,
    sampleRef: item.sampleId,
  })),
  summary: [],
});
function fixture({ job, trials }: BenchJobDetail) {
  const report = buildReport(job, trials, "finished", 1, job.createdAt);
  return { job, trials, summary: summarize(["empty"], trials), report };
}
const history = fixture(small),
  dense = fixture(large);
const output = await mkdtemp(join(tmpdir(), "orbit-long-history-"));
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
const page = await browser.newPage({
  viewport: { width: 1280, height: 900 },
  reducedMotion: "reduce",
});
const errors: string[] = [];
page.setDefaultTimeout(10000);
page.on("pageerror", (e) => errors.push(e.message));
await page.clock.install();
await page.addInitScript(installRunStream);
let reads = 0;
let largeReads = 0;
let detailTag = "";
const failedRefresh = Promise.withResolvers<void>();
let holdRefresh = false;
let fail = false;
let running = false;
const reportReads: string[] = [];
let rescored = false;
const published: (typeof history.report)[] = [];
const queued = {
  ...conversationRun("solve-4999"),
  state: "queued",
  startedAt: null,
  endedAt: null,
  exitCode: null,
  cleanup: "pending",
  stopRequested: "cancel",
  reason: "Waiting for GPU capacity",
};
const cancellation = Promise.withResolvers<void>();
let cancelling = false;
let cancels = 0;
let runReads = 0;
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname.slice("/api/v1".length);
  if (path === "/health") return route.fulfill({ json: { ok: true } });
  if (path === "/runs")
    return route.fulfill({ json: { runs: cancelling ? [queued] : [], next: null } });
  if (/^\/runs\/solve-5[1-5]\/artifacts$/.test(path))
    return route.fulfill({ json: { files: [], truncated: false } });
  if (/^\/runs\/[\w-]+$/.test(path)) {
    runReads++;
    return route.fulfill({
      json: path === `/runs/${queued.id}` ? queued : conversationRun(path.slice(6)),
    });
  }
  const { job, trials, summary, report } = path.startsWith("/bench/jobs/large") ? dense : history;
  const base = `/bench/jobs/${job.id}`;
  if (path === `${base}/timeline`)
    return route.fulfill({
      json: {
        jobId: job.id,
        createdAt: job.createdAt,
        endedAt: job.endedAt,
        schemaVersion: 2,
        analysis: { trialCount: trials.length, validExecuted: 0, measuredRuns: 0, complete: false },
        runs: trials.map((trial) => ({
          runId: trial.solveRunId,
          method: trial.method,
          phase: "solve",
          trials: [trial.id],
          state: "succeeded",
          at: { leased: job.createdAt, released: null },
          waitedFor: [],
          seconds: { queue: 15, start: 3, run: 18, cleanup: null },
        })),
      },
    });
  if (path === "/bench/jobs/large/cancel" && route.request().method() === "POST") {
    if (++cancels === 1)
      return route.fulfill({ status: 503, json: { error: "Synthetic cancellation failure" } });
    await cancellation.promise;
    job.state = "cancelled";
    return route.fulfill({ json: job });
  }
  if (path === "/bench/jobs/large/rescore" && route.request().method() === "POST") {
    assert.deepEqual(route.request().postDataJSON(), { trials: ["trial-50"] });
    const current = trials[50];
    assert(current?.outcome);
    current.history = [
      { outcome: current.outcome, verifyRunId: current.verifyRunId, endedAt: current.endedAt },
    ];
    current.outcome = { ...current.outcome, evaluation: "valid", score: 1, issues: [] };
    current.verifyRunId = "recheck-50";
    return route.fulfill({ json: { trials: [current.id], skipped: [] } });
  }
  if (path === `${base}/reports`) {
    reportReads.push(url.search);
    const reports = [report];
    if (rescored && job.id === small.job.id)
      reports.push(buildReport(job, trials, "rescore", 2, job.createdAt));
    if (job.id === small.job.id) reports.push(...published);
    if (url.searchParams.get("view") === "versions")
      return route.fulfill({ json: { reports: reports.map((r) => BenchReportVersion.parse(r)) } });
    const revision = url.searchParams.get("revision");
    if (!revision) errors.push("Unexpected full history read");
    return route.fulfill({
      json: { reports: reports.filter((r) => String(r.revision) === revision) },
    });
  }
  if (path === base) {
    if (job.id === "large") {
      largeReads++;
      if (detailTag && route.request().headers()["if-none-match"] === detailTag)
        return route.fulfill({ status: 304, headers: { ETag: detailTag } });
      if (holdRefresh) {
        await failedRefresh.promise;
        return route.fulfill({ status: 503, json: { error: "Synthetic refresh failure" } });
      }
    }
    if (job.id === small.job.id) {
      job.spec.name = `Read ${++reads}`;
      job.state = running ? "running" : "done";
      if (fail)
        return route.fulfill({ status: 503, json: { error: "Synthetic detail unavailable" } });
    }
    return route.fulfill({
      ...(detailTag && job.id === "large" && { headers: { ETag: detailTag } }),
      json: { job, trials, summary: job.id === "large" ? summarize(["empty"], trials) : summary },
    });
  }
  errors.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected request" } });
});
const button = (name: string) => page.getByRole("button", { name, exact: true });
const base = `${origin}/bench/${small.job.id}`;
const seen = (n: number) => page.getByText(`Read ${n}`, { exact: true }).first().waitFor();
const visible = (state: DocumentVisibilityState) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
try {
  await page.goto(`${base}?report=1`);
  await page.locator(".inspection-list").waitFor();
  await page
    .locator('select[aria-label="Report version"] option[value="1"]')
    .filter({ hasText: "finished" })
    .waitFor({ state: "attached" });
  assert.deepEqual([...reportReads].sort(), ["?revision=1", "?view=versions"]);
  await page.clock.fastForward(15_000);
  assert.equal(reads, 1);
  await page.clock.fastForward(46_000);
  await seen(2);
  await visible("hidden");
  await page.clock.fastForward(120_000);
  assert.equal(reads, 2);
  await visible("visible");
  await seen(3);
  assert.equal(reportReads.length, 2);
  fail = true;
  await page.locator(".inspection-actions .more-menu summary").click();
  const refreshedReports = Promise.all([
    page.waitForResponse("**/reports?view=versions"),
    page.waitForResponse("**/reports?revision=1"),
  ]);
  await button("Refresh results").click();
  await page.getByRole("alert").filter({ hasText: "Synthetic detail unavailable" }).waitFor();
  fail = false;
  await button("Retry evaluation").click();
  await seen(5);
  await refreshedReports;
  assert.deepEqual(reportReads.slice(2).sort(), ["?revision=1", "?view=versions"]);
  reportReads.length = 0;
  assert(sample.outcome);
  sample.history = [
    { verifyRunId: sample.verifyRunId, outcome: sample.outcome, endedAt: sample.endedAt },
  ];
  sample.verifyRunId = "rescored";
  sample.outcome = { ...sample.outcome, score: 1 };
  rescored = true;
  await page.clock.fastForward(61_000);
  await page
    .locator('select[aria-label="Report version"] option[value="2"]')
    .waitFor({ state: "attached" });
  assert.equal(await page.getByLabel("Report version").inputValue(), "1");
  assert.deepEqual(reportReads, ["?view=versions"]);
  reportReads.length = 0;
  await page.goto(`${base}/trials/${sample.id}?report=1&tab=config`);
  await button("Refresh trial").waitFor();
  await page.clock.fastForward(15_000);
  assert.equal(reads, 7);
  assert.deepEqual(reportReads, ["?revision=1"]);
  fail = true;
  await button("Refresh trial").click();
  await button("Retry evaluation").waitFor();
  fail = false;
  await page.clock.fastForward(5_500);
  await seen(9);
  assert.deepEqual(reportReads, ["?revision=1"]);
  reportReads.length = 0;
  running = true;
  await page.goto(base);
  await seen(10);
  running = false;
  await page.clock.fastForward(5_500);
  await seen(11);
  await page.getByLabel("Report version").waitFor();
  await page.clock.fastForward(15_000);
  assert.equal(reads, 11);
  assert.deepEqual(reportReads, ["?view=versions"]);

  reportReads.length = 0;
  history.job.reportDue = { reason: "rescore" };
  await page.goto(`${base}?report=3`);
  await page.getByText("Report r3 was not found.", { exact: false }).waitFor();
  await page
    .locator('select[aria-label="Report version"] option[value="2"]')
    .waitFor({ state: "attached" });
  delete history.job.reportDue;
  sample.outcome.cleanup = "failed";
  published.push(
    buildReport(history.job, history.trials, "rescore", 3, history.job.createdAt, (id) => ({
      ...conversationRun(id),
      cleanup: id === sample.solveRunId ? "failed" : "done",
    })),
  );
  await page.clock.fastForward(16_000);
  await page.getByText("Saved report r3", { exact: false }).waitFor();
  assert.deepEqual(reportReads.sort(), [
    "?revision=3",
    "?revision=3",
    "?view=versions",
    "?view=versions",
  ]);

  // Cleanup repair and backfill can both finish between polls without another attempt.
  const blocked = page.getByText(/SDK delivery blocked/);
  await blocked.waitFor();
  reportReads.length = 0;
  sample.outcome.cleanup = "done";
  published.push(
    buildReport(history.job, history.trials, "backfill", 4, history.job.createdAt, conversationRun),
  );
  await page.clock.fastForward(61_000);
  const picker = page.getByLabel("Report version");
  await picker.locator('option[value="4"]').waitFor({ state: "attached" });
  assert.equal(await picker.inputValue(), "3");
  assert(await blocked.isVisible());
  const nextRead = reads + 1;
  await page.clock.fastForward(61_000);
  await seen(nextRead);
  await picker.selectOption("");
  await blocked.waitFor({ state: "hidden" });
  assert.deepEqual(reportReads, ["?view=versions"]);

  const largeUrl = `${origin}/bench/large`;
  const nav = page.locator(".trial-nav");
  const back = page.locator('.trial-workspace-bar .crumbs a[href^="/bench/large"]');
  const backToReport = page.getByRole("link", { name: "Back to report r1" });
  await page.goto(`${largeUrl}/trials/trial-99?report=1&tab=config`);
  await nav.getByText("100 / 5000").waitFor();
  assert.equal(await back.getAttribute("href"), "/bench/large?report=1&page=2");
  await backToReport.click();
  await page.locator('.inspection-list a[href*="/trials/trial-99?"]').waitFor();
  assert.equal(page.url(), `${largeUrl}?report=1&page=2`);

  // The 101st sample belongs to the second task, still on the first matrix page.
  await page.goto(`${largeUrl}/trials/trial-100?report=1&view=matrix&tab=config`);
  await nav.getByText("101 / 5000").waitFor();
  assert.equal(await backToReport.getAttribute("href"), "/bench/large?report=1&view=matrix");
  await backToReport.click();
  const matrix = page.locator(".matrix tbody");
  await matrix.waitFor();
  assert.equal(await matrix.locator('a[href*="/trials/"]').count(), 300);
  const select = page.getByLabel("Initial state", { exact: true });
  assert.equal(await select.locator("option").count(), 101);
  await page.getByRole("link", { name: "View all 100 trials for task-0 · empty" }).click();
  await page.locator(".inspection-list").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("report"), "1");
  assert.equal(await page.locator(".inspection-list tbody tr").count(), 50);
  const countScans = () =>
    page.evaluateHandle(() => {
      let scans = 0;
      const methods = ["filter", "map", "some", "reduce", Symbol.iterator].map((key) => {
        const original = Reflect.get(Array.prototype, key);
        Reflect.set(
          Array.prototype,
          key,
          new Proxy(original, {
            apply(target, rows, args) {
              if (rows.length === 5000 && rows[0]?.id === "trial-0") scans++;
              return Reflect.apply(target, rows, args);
            },
          }),
        );
        return { key, original };
      });
      return () => {
        for (const { key, original } of methods) Reflect.set(Array.prototype, key, original);
        return scans;
      };
    });
  const finishCounting = await countScans();
  const badge = page.locator(".rail .rail-badge");
  await sendRunEvent(page, "run", { ...queued, id: "unrelated" });
  await badge.waitFor();
  assert.equal(await badge.textContent(), "1");
  assert.equal(await page.locator(".mobile-menu .rail-badge").textContent(), "1");
  await sendRunEvent(page, "deleted", { ids: ["unrelated"] });
  await badge.waitFor({ state: "detached" });
  assert.equal(await finishCounting.evaluate((finish) => finish()), 0);
  await finishCounting.dispose();
  await button("Next").click();
  await page.locator('.inspection-list a[href*="/trials/trial-99?"]').waitFor();
  await page.goBack();
  await matrix.waitFor();
  const last = items.at(-1);
  assert(last);
  const search = page.getByRole("searchbox", { name: "Find initial state" });
  await search.fill(last.sampleId);
  await select.selectOption(last.sampleId);
  assert.equal(await matrix.locator('a[href*="/trials/"]').count(), 1);
  await search.fill("");
  await button("Next sample options").click();
  assert.equal(await select.inputValue(), last.sampleId);
  assert.equal(await select.locator("option").count(), 102);
  await page.setViewportSize({ width: 320, height: 850 });
  await search.scrollIntoViewIfNeeded();
  assert(
    await page
      .locator(".inspection-samples")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "samples.png") });

  await button("Timing").click();
  const firstRun = page.locator(".inspection-timing tbody tr:first-child a").first();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const [action, run] of [
      ["Next runs", "solve-50"],
      ["Previous runs", "solve-0"],
    ] as const) {
      const control = button(action);
      await control.scrollIntoViewIfNeeded();
      if (width === 320) await control.press("Enter");
      else await control.click();
      await page.locator(`.inspection-timing a[title="${run}"]`).waitFor();
      await page.waitForFunction(() => document.activeElement?.matches(".inspection-timing"));
      assert.equal(await firstRun.getAttribute("title"), run);
      assert(
        await firstRun.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= innerHeight;
        }),
      );
    }
  }

  const active = dense.trials.at(-1);
  assert(active?.outcome && dense.job.capabilities);
  const outcome = active.outcome;
  dense.job.state = "running";
  dense.job.capabilities.rescore = "score";
  Object.assign(active, { state: "solving", outcome: null, endedAt: null, verifyRunId: null });
  cancelling = true;
  const before = runReads;
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${largeUrl}?result=active`);
  const list = page.locator(".inspection-list tbody");
  await list.getByText("Cancel requested").waitFor();
  assert.match(await list.innerText(), /Solve · queued/);
  assert.equal(runReads, before);
  await sendRunEvent(page, "run", { ...queued, stopRequested: null });
  await list.getByText("Cancel requested").waitFor({ state: "detached" });
  await sendRunEvent(page, "run", queued);
  await list.getByText("Cancel requested").waitFor();
  const menu = page.locator(".inspection-actions .more-menu summary");
  await menu.click();
  await button("Cancel job").click();
  await page.getByText(/Could not confirm cancellation/).waitFor();
  await menu.click();
  await button("Cancel job").click();
  await page.getByText("Requesting cancellation…").waitFor();
  await menu.click();
  assert(await button("Cancel job").isDisabled());
  cancellation.resolve();
  const progress = page.locator(".inspection-progress");
  await progress.getByText(/Cancellation requested/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /Rechecking/);
  assert.equal(cancels, 2);
  assert(await button("Rescore").isDisabled());
  await page.setViewportSize({ width: 320, height: 850 });
  await list.getByText("Solve · queued · cleanup pending").waitFor();
  await list.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "cancel-320.png") });
  await page.goto(`${largeUrl}/trials/${active.id}?tab=config`);
  const phase = page.locator(".trial-timeline");
  await phase.getByText("Cancel requested · Cleanup pending").waitFor();
  assert.doesNotMatch(await phase.innerText(), /Waiting for GPU/);

  cancelling = false;
  active.state = "done";
  active.outcome = { ...outcome, execution: "cancelled", score: null, evaluation: "unknown" };
  for (const trial of dense.trials.slice(0, 100))
    trial.outcome = {
      ...outcome,
      evaluation: "invalid",
      score: null,
      issues: ["Timeout"],
      review: null,
    };
  await page.goto(
    `${largeUrl}/trials/trial-50?tab=config&result=invalid&task=task-0&method=empty&page=2`,
  );
  await nav.getByText("51 / 100").waitFor();
  const subset = "/bench/large?result=invalid&method=empty&task=task-0";
  const earlier = dense.trials[0];
  assert(earlier?.outcome);
  const invalid = earlier.outcome;
  earlier.outcome = outcome;
  await button("Refresh trial").click();
  await nav.getByText("50 / 99").waitFor();
  assert.equal(await back.getAttribute("href"), subset);
  earlier.outcome = invalid;
  await button("Refresh trial").click();
  await nav.getByText("51 / 100").waitFor();
  assert.equal(await back.getAttribute("href"), `${subset}&page=2`);
  page.once("dialog", (dialog) => void dialog.accept());
  await button("Rescore").click();
  await nav.getByText("Outside filters · 99 matching").waitFor();
  assert.equal(await back.getAttribute("href"), `${subset}&page=2`);
  await page.screenshot({ path: join(output, "outside-320.png") });
  const next = nav.getByRole("link", { name: "Next failure" });
  assert.equal(
    await next.getAttribute("href"),
    "/bench/large/trials/trial-51?result=invalid&method=empty&task=task-0&page=2",
  );
  assert.equal(
    await nav.getByRole("link", { name: "‹ Prev" }).getAttribute("href"),
    "/bench/large/trials/trial-49?result=invalid&method=empty&task=task-0",
  );
  assert(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  const afterRescore = largeReads;
  await next.press("Enter");
  await nav.getByText("51 / 99").waitFor();
  await page.getByText("Evaluation invalid", { exact: true }).waitFor();
  assert.equal(await page.locator(".rescore-result").count(), 0);
  for (let i = 52; i <= 55; i++) {
    await next.press("Enter");
    await phase.locator(`a[href^="/runs/verify-${i}"]`).waitFor();
  }
  assert.equal(largeReads, afterRescore);
  await page.goBack();
  await phase.locator('a[href^="/runs/verify-54"]').waitFor();
  assert.equal(largeReads, afterRescore);

  // A manual rescore of a cancelled Job is still allowed once its original Trials have ended.
  const recheck = dense.trials[51];
  assert(recheck?.outcome);
  recheck.history = [
    { outcome: recheck.outcome, verifyRunId: recheck.verifyRunId, endedAt: recheck.endedAt },
  ];
  Object.assign(recheck, {
    outcome: null,
    state: "verifying",
    verifyRunId: "recheck-51",
    endedAt: null,
  });
  await page.clock.fastForward(31_000);
  await nav.getByText("53 / 98").waitFor();
  assert.equal(largeReads, afterRescore + 1);
  // Navigation during a slow refresh must preserve the request and its scheduled retry.
  holdRefresh = true;
  const pending = page.waitForRequest("**/api/v1/bench/jobs/large");
  await button("Refresh trial").click();
  await pending;
  await page.goForward();
  await phase.locator('a[href^="/runs/verify-55"]').waitFor();
  assert.equal(largeReads, afterRescore + 2);
  holdRefresh = false;
  failedRefresh.resolve();
  await button("Retry evaluation").waitFor();
  await page.clock.fastForward(5500);
  await button("Retry evaluation").waitFor({ state: "hidden" });
  assert.equal(largeReads, afterRescore + 3);
  detailTag = 'W/"rechecking"';
  await page.goto(`${largeUrl}?result=active`);
  await progress.getByText("Rechecking saved output").waitFor();
  assert.doesNotMatch(await progress.innerText(), /Cancellation requested/);
  const unchanged = async () => {
    const scans = await countScans();
    for (let i = 0; i < 2; i++) {
      const refresh = page.waitForResponse("**/api/v1/bench/jobs/large");
      await page.clock.fastForward(5500);
      assert.equal((await refresh).status(), 304);
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
      );
    }
    assert.equal(await scans.evaluate((finish) => finish()), 0);
    await scans.dispose();
  };
  await unchanged();
  await progress.getByText("Rechecking saved output").waitFor();
  assert.equal(await button("Retry evaluation").count(), 0);
  await page.goto(`${largeUrl}/trials/trial-55?tab=config`);
  await phase.locator('a[href^="/runs/verify-55"]').waitFor();
  await unchanged();
  await phase.locator('a[href^="/runs/verify-55"]').waitFor();
  assert.deepEqual(errors, []);
  console.log({ output, reads, samples: items.length });
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
  console.error({ output, reads, errors });
  throw error;
} finally {
  cancellation.resolve();
  failedRefresh.resolve();
  await browser.close();
  await server.close();
}
