// Local Chromium with synthetic Runs and two reports built by the production aggregator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchConsolidateResult, BenchReportVersion } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { buildReport, summarize } from "../../../orbit/src/bench/summary.ts";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-report-ui-"));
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
page.on("console", (message) => {
  if (
    message
      .text()
      .startsWith("Failed to load resource: the server responded with a status of 409") &&
    message.location().url.endsWith("/api/v1/bench/jobs/demo/delete")
  )
    return;
  if (
    message
      .text()
      .startsWith("Failed to load resource: the server responded with a status of 503") &&
    /\/api\/v1\/(runs\/solve-2(\/artifacts)?|bench\/jobs\/demo\/(rescore|reports\?.+))$/.test(
      message.location().url,
    )
  )
    return;
  if (message.type() === "error") errors.push(message.text());
});
const { job, trials: templates } = conversationJob();
const template = templates[0];
assert(template?.outcome);
const tasks = [
  "django__django-13710",
  "sympy__sympy-21596",
  "pytest-dev__pytest-8963",
  "numpy__numpy-1085",
  "sphinx__sphinx-8440",
  "matplotlib__matplotlib-23913",
  "astropy__astropy-14321",
  "pylint__pylint-6903",
  "django__django-14048",
  "seaborn__seaborn-2848",
  "scikit-learn__scikit-learn-26542",
  "xarray__xarray-8862",
];
job.id = "demo";
job.spec.name = "Patch validation";
job.spec.benchmark = "SWE-bench Verified";
assert(job.capabilities);
job.capabilities.rescore = "score";
job.spec.tasks = tasks;
const content = `${tasks.join("\r\n")}\r\n`;
job.taskFile = { sha256: createHash("sha256").update(content).digest("hex") };
const at = job.createdAt;
const outcome = { ...template.outcome, review: null };
const trials = tasks.map((task, i) => ({
  ...template,
  id: `trial-${i}`,
  task,
  jobId: job.id,
  solveRunId: `solve-${i}`,
  verifyRunId: `verify-${i}`,
  endedAt: new Date(Date.parse(at) + ((i % 5) + 2) * 122000).toISOString(),
  outcome:
    i <= 2
      ? { ...outcome, evaluation: "invalid" as const, issues: ["Verifier timed out"], score: null }
      : { ...outcome, score: i < 6 ? 0 : 1 },
}));
const run = (id: string) => {
  const recorded = conversationRun(id);
  recorded.endedAt = new Date(
    Date.parse(recorded.startedAt ?? at) + ((Number(id.split("-").at(-1)) % 5) + 1) * 100000,
  ).toISOString();
  return recorded;
};
const first = buildReport(job, trials, "finished", 1, at, run);
const changed = trials[2];
assert(changed);
changed.history = [
  { verifyRunId: changed.verifyRunId, outcome: changed.outcome, endedAt: changed.endedAt },
];
changed.verifyRunId = "rechecked-2";
changed.outcome = { ...outcome, score: 1 };
const second = buildReport(job, trials, "rescore", 3, at, run);
const detail = { job, trials, summary: summarize(["empty"], trials) };
const reportReads: string[] = [];
const reportGate = Promise.withResolvers<void>();
let holdReport = false;
let running = false;
let missingRevision: Promise<void> | undefined;
let failVersions = false;
let failReport = false;
const rescoreRequests: unknown[] = [];
const solveGate = Promise.withResolvers<void>();
const startupGate = Promise.withResolvers<void>();
const startup = conversationRun("startup");
startup.state = "failed";
startup.startedAt = null;
startup.exitCode = null;
startup.reason = "Synthetic Docker image pull failed";
const rescoreGate = Promise.withResolvers<void>();
const deleteGate = Promise.withResolvers<void>();
const removals: { expectedRuns: string[]; expectedTrials: number }[] = [];
let failSolve = true;
let failArtifacts = false;
let activeSibling = false;
let copyReads = 0;

await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname.slice("/api/v1".length);
  if (path === "/bench/jobs/demo/consolidate" && route.request().method() === "POST") {
    const { sources, dryRun, expect } = route.request().postDataJSON();
    const digest = "a".repeat(64);
    assert.deepEqual(sources, ["retry"]);
    assert.equal(expect, dryRun ? undefined : digest);
    return route.fulfill({
      json: BenchConsolidateResult.parse({
        digest,
        dryRun,
        adopted: [{ task: "task", sourceJob: "retry", sourceTrial: "attempt", trial: "trial-1" }],
        reclassified: [],
        removedJobs: ["retry"],
        removedRuns: ["old-solve"],
        leftovers: dryRun ? [] : ["/data/bench/retry"],
      }),
    });
  }
  if (path === "/bench/jobs/demo/delete" && route.request().method() === "POST") {
    removals.push(route.request().postDataJSON());
    if (removals.length === 1) {
      changed.history.push({
        verifyRunId: changed.verifyRunId,
        outcome: changed.outcome,
        endedAt: changed.endedAt,
      });
      changed.verifyRunId = "new-verifier";
      return route.fulfill({ status: 409, json: { error: "Job changed since confirmation." } });
    }
    await deleteGate.promise;
    return route.fulfill({
      json: { deleted: ["solve-1", "verify-1"], leftovers: ["/data/bench/demo"] },
    });
  }
  if (path === "/bench/jobs/demo/rescore" && route.request().method() === "POST") {
    rescoreRequests.push(route.request().postDataJSON());
    await rescoreGate.promise;
    if (rescoreRequests.length === 2)
      return route.fulfill({ status: 503, json: { error: "Synthetic rescore failure" } });
    return route.fulfill({
      json:
        rescoreRequests.length === 1
          ? { trials: ["trial-0"], skipped: [{ trial: "trial-1", reason: "Solve output expired" }] }
          : { trials: [changed.id], skipped: [] },
    });
  }
  if (route.request().method() === "GET") {
    if (path === "/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/health") return route.fulfill({ json: { ok: true } });
    if (path === "/benchmarks")
      return route.fulfill({
        json: {
          benchmarks: [
            {
              name: job.spec.benchmark,
              path: "/synthetic",
              adapter: "/synthetic/adapter.py",
              config: {},
              env: {},
              passEnv: [],
              createdAt: at,
              updatedAt: at,
            },
          ],
        },
      });
    if (path === "/agents") return route.fulfill({ json: { agents: [] } });
    if (path === "/auth") return route.fulfill({ json: { profiles: [] } });
    if (path.endsWith("/compatibility")) return route.fulfill({ json: { agents: [], rows: [] } });
    if (path.endsWith("/tasks"))
      return route.fulfill({
        json: {
          tasks: tasks.map((id) => ({ id, supported: true, tags: {} })),
          capabilities: job.capabilities,
          metrics: [],
        },
      });
    if (path === "/runs") return route.fulfill({ json: { runs: [], next: null } });
    if (path === "/bench/jobs/demo" && url.search === "?view=job") {
      copyReads++;
      return route.fulfill({ json: { job } });
    }
    if (path === "/bench/jobs/demo" && running)
      return route.fulfill({
        json: { ...detail, job: { ...job, state: "running", endedAt: null } },
      });
    if (path === "/bench/jobs/demo")
      return route.fulfill({
        json: activeSibling
          ? { ...detail, trials: trials.map((t, i) => (i === 0 ? { ...t, state: "solving" } : t)) }
          : detail,
      });
    if (path === "/bench/jobs/demo/reports") {
      reportReads.push(url.search);
      const revision = url.searchParams.get("revision");
      if (url.searchParams.get("view") === "versions") {
        if (failVersions)
          return route.fulfill({ status: 503, json: { error: "Synthetic index failure" } });
        return route.fulfill({
          json: { reports: [first, second].map((r) => BenchReportVersion.parse(r)) },
        });
      }
      if (!revision) errors.push("Unexpected full report history");
      if (failReport)
        return route.fulfill({ status: 503, json: { error: "Synthetic revision failure" } });
      if (revision === "1" && missingRevision) {
        await missingRevision;
        return route.fulfill({ json: { reports: [] } });
      }
      if (revision === "1" && holdReport) await reportGate.promise;
      const reports =
        revision === "2"
          ? [{ ...first, jobId: "other", revision: 2 }, second]
          : [first, second].filter((r) => String(r.revision) === revision);
      return route.fulfill({ json: { reports } });
    }
    if (path === "/bench/jobs/demo/tasks-file")
      return route.fulfill({ json: { ...job.taskFile, content } });
    if (path === "/bench/jobs/demo/timeline")
      return route.fulfill({
        json: {
          jobId: job.id,
          createdAt: at,
          endedAt: at,
          schemaVersion: 2,
          analysis: { trialCount: 1, validExecuted: 0, measuredRuns: 0, complete: false },
          runs: [
            {
              runId: "solve-2",
              phase: "solve",
              method: "empty",
              trials: [changed.id],
              state: "succeeded",
              at: { leased: at, released: null },
              measurement: {
                seconds: { command: 16, postCommand: 2 },
                waits: [{ category: "startup", seconds: 15 }],
                cleanup: "pending",
                phases: [],
              },
              waitedFor: ["Startup slots"],
              seconds: { queue: 15, start: 3, run: 18, cleanup: null },
            },
          ],
        },
      });
    if (path === "/runs/startup") {
      await startupGate.promise;
      return route.fulfill({ json: startup });
    }
    if (path === "/runs/solve-2" && failSolve) {
      await solveGate.promise;
      return route.fulfill({ status: 503, json: { error: "Synthetic run failure" } });
    }
    if (path === "/runs/solve-2/artifacts" && failArtifacts)
      return route.fulfill({ status: 503, json: { error: "Synthetic listing failure" } });
    if (path.endsWith("/artifacts"))
      return route.fulfill({ json: { files: [], truncated: false } });
    if (/^\/runs\/[\w-]+$/.test(path)) return route.fulfill({ json: run(path.slice(6)) });
  }
  errors.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected request" } });
});
const exact = (name: string) => page.getByRole("button", { name, exact: true });
const score = page.locator(".inspection-ring strong");
const version = page.getByRole("combobox", { name: "Report version", exact: true });
const base = `${origin}/bench/demo`;
try {
  await page.goto(base);
  await score.getByText("70.0%").waitFor();
  await version.waitFor();
  assert.deepEqual(reportReads, ["?view=versions"]);
  assert.deepEqual(
    await version
      .locator("option")
      .evaluateAll((options) => options.map((o) => o.getAttribute("value"))),
    ["", "3", "1"],
  );
  await version.selectOption("1");
  await score.getByText("66.7%").waitFor();
  assert.deepEqual(reportReads, ["?view=versions", "?revision=1"]);
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  await page.screenshot({ path: join(output, "report.png") });
  await exact("Show all 3 invalid trials").click();
  assert.equal(await page.locator(".inspection-list tbody tr").count(), 3);
  await page.getByRole("searchbox", { name: "Search tasks" }).fill("django");
  await page.getByRole("link", { name: "Reuse 1 task", exact: true }).waitFor();
  await page.screenshot({ path: join(output, "filtered.png") });
  await exact("Clear filters").click();
  assert.equal(await page.locator(".inspection-list tbody tr").count(), 12);
  assert.equal(new URL(page.url()).searchParams.get("report"), "1");
  assert.equal(await page.getByRole("searchbox", { name: "Search tasks" }).inputValue(), "");
  await page.getByRole("combobox", { name: "Result", exact: true }).selectOption("invalid");
  assert.equal(await page.locator(".inspection-list tbody tr").count(), 3);
  const pin = "report=1&result=invalid&job=demo&trial=";
  await page.locator(`.inspection-list a[href="/runs/solve-2?${pin}trial-2"]`).waitFor();
  reportReads.length = 0;
  await page.getByRole("link", { name: changed.task, exact: true }).click();
  await page.getByText("Loading solve run…", { exact: true }).waitFor();
  assert.equal(await page.getByText("No solve run", { exact: true }).count(), 0);
  assert.deepEqual(reportReads, ["?revision=1"]);
  solveGate.resolve();
  await page.getByText("Could not load solve run", { exact: true }).waitFor();
  failSolve = false;
  failArtifacts = true;
  await page
    .getByRole("alert")
    .filter({ hasText: "Synthetic run failure" })
    .getByText("Retry")
    .click();
  const listingFailure = page.getByRole("alert").filter({ hasText: "Synthetic listing failure" });
  await listingFailure.waitFor();
  failArtifacts = false;
  await listingFailure.getByText("Retry").click();
  await page.locator(`.trial-timeline a[href="/runs/verify-2?${pin}trial-2"]`).waitFor();
  await page.locator(`a[href="/runs/solve-2?${pin}trial-2&tab=artifacts"]`).waitFor();
  await page.locator(".trial-issues").getByText("Verifier timed out").waitFor();
  assert.equal(await page.locator('a[href^="/runs/rechecked-2"]').count(), 0);
  assert.equal(await exact("Export").count(), 0);
  failArtifacts = true;
  await page.getByRole("link", { name: "Outputs", exact: true }).click();
  await page.getByText("Could not load this directory").waitFor();
  failArtifacts = false;
  await exact("Retry listing").click();
  await page.getByText("No outputs", { exact: true }).waitFor();

  await page.locator(".trial-nav a").filter({ hasText: "Next ›" }).click();
  await page.locator(`.trial-timeline a[href="/runs/verify-1?${pin}trial-1"]`).waitFor();
  assert.deepEqual(reportReads, ["?revision=1"]);
  await page.getByRole("link", { name: "Back to report r1" }).click();
  await score.getByText("66.7%").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("result"), "invalid");
  await exact("Matrix").click();
  assert.equal(await page.locator(".matrix tbody a").count(), 3);
  const cells = page.locator(".matrix tbody a.score");
  const middle = cells.nth(1);
  const middleHref = await middle.getAttribute("href");
  await middle.press("Enter");
  await page.locator(".trial-head").waitFor();
  await page.goBack();
  const focusedCell = page.locator(".matrix tbody a.score:focus");
  await focusedCell.waitFor();
  assert.equal(await focusedCell.getAttribute("href"), middleHref);
  await page.keyboard.press("Tab");
  assert(await cells.nth(2).evaluate((el) => el === document.activeElement));
  await version.selectOption("3");
  await score.getByText("70.0%").waitFor();
  assert.equal(await page.locator(".matrix tbody a").count(), 2);
  await exact("Setup").click();
  const saving = page.waitForEvent("download");
  await exact("Download original tasks").click();
  const file = await (await saving).path();
  assert(file);
  assert.equal(await readFile(file, "utf8"), content);
  await exact("Timing").click();
  await page.getByText("Partial timing", { exact: false }).waitFor();
  await page.getByText("Stage details", { exact: true }).click();
  await page.getByText("After command", { exact: false }).waitFor();
  await page.getByText("startup 15s", { exact: true }).click();
  await page.getByText("Startup slots", { exact: false }).waitFor();
  const downloading = page.waitForEvent("download");
  await exact("Timeline JSON").click();
  const jsonFile = await (await downloading).path();
  assert(jsonFile);
  assert.equal(JSON.parse(await readFile(jsonFile, "utf8")).schemaVersion, 2);
  // A pinned link can precede the first published report. Either response can arrive first.
  const missing = page.getByText("Report r1 was not found.", { exact: false });
  for (const order of ["missing first", "versions first", "still missing"]) {
    reportReads.length = 0;
    const gate = Promise.withResolvers<void>();
    running = true;
    missingRevision = gate.promise;
    const initialRead = page.waitForRequest("**/reports?revision=1");
    await page.goto(`${base}?report=1`);
    await initialRead;
    await version.waitFor();
    if (order === "missing first") {
      gate.resolve();
      await missing.waitFor();
    }
    assert.deepEqual(reportReads, ["?revision=1"]);
    running = false;
    if (order !== "still missing") missingRevision = undefined;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await version
      .locator('option[value="1"]')
      .filter({ hasText: "finished" })
      .waitFor({ state: "attached" });
    const retry =
      order === "still missing"
        ? page.waitForRequest((r) => r.url().endsWith("/reports?revision=1"))
        : null;
    gate.resolve();
    if (retry) {
      await retry;
      await missing.waitFor();
      await version.selectOption("3");
      await score.getByText("70.0%").waitFor();
      assert.deepEqual(reportReads, [
        "?revision=1",
        "?view=versions",
        "?revision=1",
        "?revision=3",
      ]);
    } else {
      await score.getByText("66.7%").waitFor();
      assert.deepEqual(reportReads, ["?revision=1", "?view=versions", "?revision=1"]);
    }
    missingRevision = undefined;
  }
  await page.goto(`${base}?report=77`);
  await page.getByText("Report r77 was not found.", { exact: false }).waitFor();
  assert.equal(await page.locator(".inspection-list").count(), 0);
  assert.equal(await exact("Export").count(), 0);
  await page.goto(`${base}?report=2`);
  await page.getByText("Report r2 was not found.", { exact: false }).waitFor();
  assert.equal(await exact("Export").count(), 0);
  for (const query of ["report=latest", "report=1&report=3", "report=0"]) {
    reportReads.length = 0;
    await page.goto(`${base}?${query}`);
    await page.getByRole("alert").filter({ hasText: "Invalid report version" }).waitFor();
    await version.locator('option[value="3"]').waitFor({ state: "attached" });
    assert.deepEqual(reportReads, ["?view=versions"]);
    assert.equal(await exact("Export").count(), 0);
  }
  const solve = `${origin}/runs/solve-2?job=demo&trial=trial-2&tab=artifacts`;
  const invalidReport = page.getByRole("alert").filter({ hasText: "Invalid report version" });
  for (const url of [`${base}/trials/trial-2?`, `${solve}&`]) {
    reportReads.length = 0;
    await page.goto(`${url}report=1&report=3&result=invalid`);
    await invalidReport.waitFor();
    assert.deepEqual(reportReads, []);
    await page.getByRole("link", { name: "Back to the report" }).click();
    await version.locator('option[value="3"]').waitFor({ state: "attached" });
    assert.equal(await version.inputValue(), "invalid");
    assert.equal(page.url(), `${base}?report=1&report=3&result=invalid`);
    assert.deepEqual(reportReads, ["?view=versions"]);
    await version.selectOption("3");
    await score.getByText("70.0%").waitFor();
    assert.equal(page.url(), `${base}?report=3&result=invalid`);
    assert.deepEqual(reportReads, ["?view=versions", "?revision=3"]);
    await page.goBack();
    await invalidReport.waitFor();
    assert.equal(await version.inputValue(), "invalid");
  }
  for (const value of ["01", "1&report=1", "9007199254740992"]) {
    reportReads.length = 0;
    await page.goto(`${solve}&report=${value}`);
    await invalidReport.waitFor();
    assert.deepEqual(reportReads, []);
  }
  await page.goto(`${solve}&report=1&result=invalid`);
  await page.getByRole("link", { name: "← Trial · Report r1" }).click();
  assert.equal(page.url(), `${base}/trials/trial-2?report=1&result=invalid`);
  await page.getByRole("link", { name: "Back to report r1" }).click();
  await score.getByText("66.7%").waitFor();
  assert.equal(await version.inputValue(), "1");
  job.spec.name = "A particularly long evaluation title ".repeat(3).trim();
  reportReads.length = 0;
  failVersions = true;
  await page.goto(`${base}?report=1`);
  await score.getByText("66.7%").waitFor();
  await page.getByRole("alert").filter({ hasText: "Synthetic index failure" }).waitFor();
  assert.equal(await version.inputValue(), "1");
  assert.deepEqual([...reportReads].sort(), ["?revision=1", "?view=versions"]);
  assert(await exact("Export").isVisible());
  failVersions = false;
  await exact("Retry report versions").click();
  await version.locator('option[value="3"]').waitFor({ state: "attached" });
  assert.equal(reportReads.filter((s) => s === "?revision=1").length, 1);
  for (const width of [1024, 1280, 1680]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.locator(".inspection-head h1").getAttribute("title"), job.spec.name);
    assert(
      await page.locator(".inspection-head").evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    assert(await exact("Export").isVisible());
  }
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 890 });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.finished.catch(() => {})),
      ).then(() => {}),
    );
    const fits = await page
      .locator(".evaluation-detail")
      .evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          document.documentElement.scrollWidth <= innerWidth,
      );
    await page.screenshot({ path: join(output, `${theme}.png`) });
    assert(fits);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  reportReads.length = 0;
  failReport = true;
  await version.selectOption("3");
  await page.getByRole("alert").filter({ hasText: "Synthetic revision failure" }).waitFor();
  assert.equal(await exact("Export").count(), 0);
  assert.equal(await page.locator(".inspection-list").count(), 0);
  failReport = false;
  await exact("Retry saved report").click();
  await score.getByText("70.0%").waitFor();
  assert.deepEqual(reportReads, ["?revision=3", "?revision=3"]);

  holdReport = true;
  const delayed = page.waitForRequest("**/reports?revision=1");
  await version.selectOption("1");
  await delayed;
  await page.getByText("Loading saved report…").waitFor();
  assert.equal(await exact("Export").count(), 0);
  await version.selectOption("3");
  await score.getByText("70.0%").waitFor();
  reportGate.resolve();
  await exact("Export").click();
  await exact("Report JSON").click();
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download report JSON" }).click();
  const downloaded = await (await download).path();
  assert(downloaded);
  assert.deepEqual(
    JSON.parse(await readFile(downloaded, "utf8")),
    JSON.parse(JSON.stringify(second)),
  );
  await page.keyboard.press("Escape");
  assert.equal(await version.inputValue(), "3");
  assert.deepEqual(reportReads, ["?revision=3", "?revision=3", "?revision=1", "?revision=3"]);

  await page.goto(base);
  page.on("dialog", (dialog) => void dialog.accept());
  const more = page.locator(".inspection-actions .more-menu summary");
  await more.click();
  await exact("Rescore").click();
  await page.getByText("Requesting verification…").waitFor();
  await more.click();
  assert(await exact("Rescore").isDisabled());
  assert(await exact("Delete job").isDisabled());
  rescoreGate.resolve();
  await page.getByText("Skipped 1 · View reasons").click();
  await page.getByText("trial-1 · Solve output expired").waitFor();
  assert.deepEqual(rescoreRequests, [{}]);
  activeSibling = true;
  await page.goto(`${base}/trials/${changed.id}`);
  await exact("Rescore").waitFor();
  assert(await exact("Rescore").isDisabled());
  activeSibling = false;
  await page.reload();
  await exact("Rescore").click();
  await page.getByRole("alert").filter({ hasText: "Synthetic rescore failure" }).waitFor();
  await exact("Rescore").click();
  await page.getByText("Verification requested for 1 trial.").waitFor();
  assert.equal(await page.getByText(/Synthetic rescore failure/).count(), 0);
  assert.deepEqual(rescoreRequests, [{}, { trials: [changed.id] }, { trials: [changed.id] }]);

  const failed = trials[0];
  assert(failed);
  const original = { ...failed };
  const failure = { ...failed.outcome, execution: "failed", issues: [startup.reason] };
  Object.assign(failed, { solveRunId: startup.id, verifyRunId: null, outcome: failure });
  await page.goto(`${base}/trials/${failed.id}`);
  const reuseSetup = page.getByRole("link", { name: "Reuse setup", exact: true });
  await page.getByText("Loading solve run…", { exact: true }).waitFor();
  assert.equal(await reuseSetup.count(), 0);
  startupGate.resolve();
  await reuseSetup.waitFor();
  assert.equal(await reuseSetup.getAttribute("href"), "/bench/new?from=demo");
  assert.equal(await exact("Rescore").count(), 0);
  await page.getByText(/no output to rescore/).waitFor();

  startup.startedAt = at;
  await page.reload();
  await page.locator('.trial-timeline a[href^="/runs/startup"]').waitFor();
  assert(await exact("Rescore").isEnabled(), "Failed solves can still produce output");
  Object.assign(failed, { solveRunId: null, outcome: { ...failure, execution: "skipped" } });
  await page.reload();
  await reuseSetup.waitFor();
  Object.assign(failed.outcome, { review: template.outcome.review });
  await page.reload();
  await exact("Rescore").waitFor();
  assert.equal(await reuseSetup.count(), 0);
  Object.assign(failed, original);

  const last = "selected-#299,+&source=other";
  const selected = [
    ...Array.from({ length: 299 }, (_, i) => `selected-${i}-${"x".repeat(62)}`),
    last,
  ];
  tasks.push(...selected);
  trials.push(
    ...selected.map((task, i) => ({
      ...changed,
      id: `selected-${i}`,
      task,
      solveRunId: `more-solve-${i}`,
      verifyRunId: `more-verify-${i}`,
    })),
  );
  detail.summary = summarize(["empty"], trials);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${base}?q=selected&page=2#results`);
  const taskLink = page.locator(".inspection-list tbody td:first-child a").nth(34);
  const focusedTask = page.locator(".inspection-list a:focus");
  await taskLink.waitFor();
  assert.equal(await focusedTask.count(), 0);
  const taskHref = await taskLink.getAttribute("href");
  assert(taskHref);
  const taskId = new URL(taskHref, base).pathname.split("/").at(-1);
  const jumpInput = page.getByRole("combobox", { name: "Search pages, groups and runs" });
  await version.waitFor();
  await taskLink.focus();
  const top = () => taskLink.evaluate((el) => el.getBoundingClientRect().top);
  const originalTop = await top();
  for (const action of ["narrow", "keyboard", "pointer", "wheel", "search", "removed"]) {
    if (action === "pointer") await taskLink.click();
    else await taskLink.press("Enter");
    await page.locator(".trial-head").waitFor();
    const delayed = Promise.withResolvers<void>();
    const path = "**/api/v1/bench/jobs/demo";
    await page.route(
      path,
      async (route) => {
        await delayed.promise;
        if (action === "removed")
          return route.fulfill({
            json: { ...detail, trials: trials.filter((t) => t.id !== taskId) },
          });
        return route.fallback();
      },
      { times: 1 },
    );
    await Promise.all([page.waitForRequest(path), page.goBack()]);
    if (action === "wheel") {
      await page.evaluate(() =>
        document.addEventListener(
          "wheel",
          () => {
            document.documentElement.dataset.wheel = "seen";
          },
          { once: true },
        ),
      );
      await page.mouse.wheel(0, 130);
      await page.waitForFunction(() => document.documentElement.dataset.wheel === "seen");
    } else if (action === "search") {
      await page.keyboard.press("Control+k");
      await jumpInput.fill("synthetic focus");
    }
    delayed.resolve();
    await taskLink.waitFor();
    await page.waitForFunction(
      () => (document.querySelector(".evaluation-detail")?.parentElement?.scrollTop ?? 0) > 0,
    );
    if (action === "narrow" || action === "keyboard") {
      assert(await taskLink.evaluate((el) => el === document.activeElement));
      assert.equal(await focusedTask.getAttribute("href"), taskHref);
      if (action === "narrow") {
        await version.waitFor();
        assert(Math.abs((await top()) - originalTop) < 2);
        await page.setViewportSize({ width: 1280, height: 900 });
      } else {
        await page.keyboard.press("Tab");
        assert.match((await focusedTask.getAttribute("href")) ?? "", /more-solve-/);
      }
    } else assert.equal(await focusedTask.count(), 0, action);
    if (action === "search") {
      assert(await jumpInput.evaluate((el) => el === document.activeElement));
      await page.keyboard.press("Escape");
    }
    if (action === "removed") assert.notEqual(await taskLink.getAttribute("href"), taskHref);
  }
  await page.reload();
  const reuse = page.getByRole("link", { name: "Reuse 300 tasks" });
  assert.equal(copyReads, 0);
  await reuse.press("Enter");
  const picked = page.getByText("300 selected", { exact: true });
  await picked.waitFor();
  assert.equal(copyReads, 1);
  const target = new URL(page.url());
  assert.equal(target.search, "?from=demo&taskSubset=300");
  assert(target.hash.length > 16384);
  await page.goBack();
  await reuse.waitFor();
  assert.equal(await focusedTask.count(), 0);
  assert(await reuse.evaluate((el) => el !== document.activeElement));
  assert.equal(page.url(), `${base}?q=selected&page=2#results`);
  await page.goForward();
  await picked.waitFor();
  assert.equal(page.url(), target.href);
  const response = await page.reload();
  assert.equal(response?.status(), 200);
  await picked.waitFor();
  assert.equal(copyReads, 3, "Copy, forward and reload each need one Job record");
  assert(!(await page.locator(".bench-task-picker input").first().isChecked()));
  await page.getByLabel("Find tasks").fill(last);
  assert(await page.locator(".bench-task-picker input").isChecked());
  await page.goto(`${target.origin}${target.pathname}${target.search}`);
  await page.getByText("Task selection is incomplete").waitFor();
  assert.equal(await exact("Continue").count(), 0);

  await page.goto(base);
  await more.click();
  await exact("Merge retries").click();
  await page.getByLabel("Source job IDs").fill("retry");
  await exact("Preview").click();
  await page.getByText("Removed runs (1)").waitFor();
  await page.getByLabel(/To apply, type/).fill(job.id);
  await exact("Apply merge").click();
  const notice = page.getByRole("dialog", { name: "Cleanup incomplete" });
  await notice.getByText("Merged 1 trial, marked 0 invalid").waitFor();
  assert.equal(await notice.getByRole("textbox").inputValue(), "/data/bench/retry");
  await notice.getByRole("button", { name: "Done" }).click();

  await more.click();
  await exact("Delete job").click();
  await page.getByLabel(/To confirm/).fill(job.id);
  await exact("Delete this job").click();
  await page.getByRole("alert").filter({ hasText: "The trials or runs changed" }).waitFor();
  assert(await exact("Delete this job").isDisabled());
  assert.equal(removals.length, 1);
  const initial = removals[0];
  assert(initial);
  assert(initial.expectedRuns.includes("verify-2"));
  assert(initial.expectedRuns.includes("rechecked-2"));
  assert.equal(initial.expectedTrials, trials.length);
  assert.equal(initial.expectedRuns.length, new Set(initial.expectedRuns).size);
  assert(!initial.expectedRuns.includes("new-verifier"));
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await more.click();
  await exact("Delete job").click();
  await page.getByLabel(/To confirm/).fill(job.id);
  const deleting = page.waitForRequest((request) =>
    request.url().endsWith("/api/v1/bench/jobs/demo/delete"),
  );
  await exact("Delete this job").click();
  const body = (await deleting).postDataJSON();
  assert(body.expectedRuns.includes("new-verifier"));
  assert.equal(body.expectedRuns.length, initial.expectedRuns.length + 1);
  await exact("Close").click();
  await page.getByRole("link", { name: "Reuse setup", exact: true }).click();
  await page.waitForURL("**/bench/new?from=demo");
  deleteGate.resolve();
  await notice.getByText("Deleted job and 2 runs").waitFor();
  assert.equal(await notice.getByRole("textbox").inputValue(), "/data/bench/demo");
  assert.equal(new URL(page.url()).pathname, "/bench/new");
  await notice.getByRole("button", { name: "Done" }).click();
  assert.deepEqual(errors, []);
  console.log({
    output,
    checked:
      "Report selection, scoring history, navigation, download, timing, missing report, 320px, run and output retries, rescore guards, large subset reload, merge residue and delayed deletion",
  });
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png") });
  console.error({ output, errors });
  throw error;
} finally {
  await browser.close();
  await server.close();
}
