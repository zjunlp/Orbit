// Local Chromium with synthetic Runs and two reports built by the production aggregator.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
    Date.parse(recorded.startedAt ?? at) + ((Number(id.split("-")[1]) % 5) + 1) * 100000,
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
const second = buildReport(job, trials, "rescore", 2, at, run);
const detail = { job, trials, summary: summarize(["empty"], trials) };

await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
  if (route.request().method() === "GET") {
    if (path === "/stream")
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path === "/health") return route.fulfill({ json: { ok: true } });
    if (path === "/runs") return route.fulfill({ json: { runs: [], next: null } });
    if (path === "/bench/jobs/demo") return route.fulfill({ json: detail });
    if (path === "/bench/jobs/demo/reports")
      return route.fulfill({ json: { reports: [first, second] } });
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
    if (path.endsWith("/artifacts"))
      return route.fulfill({ json: { files: [], truncated: false } });
    if (/^\/runs\/[\w-]+$/.test(path)) return route.fulfill({ json: run(path.slice(6)) });
  }
  errors.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected request" } });
});
const exact = (name: string) => page.getByRole("button", { name, exact: true });
const score = page.locator(".inspection-ring strong");
const version = page.getByLabel("Report version");
const base = `${origin}/bench/demo`;
try {
  await page.goto(base);
  await score.getByText("70.0%").waitFor();
  await version.selectOption("1");
  await score.getByText("66.7%").waitFor();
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
  await page.getByRole("link", { name: changed.task, exact: true }).click();
  await page.locator(`.trial-timeline a[href="/runs/verify-2?${pin}trial-2"]`).waitFor();
  await page.locator(`a[href="/runs/solve-2?${pin}trial-2&tab=artifacts"]`).waitFor();
  await page.locator(".trial-issues").getByText("Verifier timed out").waitFor();
  assert.equal(await page.locator('a[href^="/runs/rechecked-2"]').count(), 0);
  assert.equal(await exact("Export").count(), 0);

  await page.locator(".trial-nav a").filter({ hasText: "Next ›" }).click();
  await page.locator(`.trial-timeline a[href="/runs/verify-1?${pin}trial-1"]`).waitFor();
  await page.getByRole("link", { name: "Back to report r1" }).click();
  await score.getByText("66.7%").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("result"), "invalid");
  await exact("Matrix").click();
  assert.equal(await page.locator(".matrix tbody a").count(), 3);
  await version.selectOption("2");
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
  await page.goto(`${base}?report=77`);
  await page.getByText("Report r77 was not found.", { exact: false }).waitFor();
  assert.equal(await page.locator(".inspection-list").count(), 0);
  assert.equal(await exact("Export").count(), 0);
  job.spec.name = "A particularly long evaluation title ".repeat(3).trim();
  await page.goto(`${base}?report=1`);
  await score.getByText("66.7%").waitFor();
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
  assert.deepEqual(errors, []);
  console.log({
    output,
    checked:
      "Report selection, scoring history, navigation, download, timing, missing report, 320px",
  });
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png") });
  console.error({ output, errors });
  throw error;
} finally {
  await browser.close();
  await server.close();
}
