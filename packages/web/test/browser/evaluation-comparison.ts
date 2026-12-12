// Explicit saved-job and comparison replies; no benchmark execution or daemon mutations.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BenchJob, Outcome, Trial } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { compareJobs } from "../../../orbit/src/bench/summary.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-evaluation-comparison-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const at = "2026-12-02T00:00:00Z";
const saved = new Map<string, { job: BenchJob; trials: Trial[] }>();
for (const id of ["older", "recent", ...Array.from({ length: 12 }, (_, i) => `legacy-${i}`)]) {
  const job = BenchJob.parse({
    id,
    spec: {
      name: `${id} evaluation with a long descriptive name for mobile review`,
      benchmark: "fixture",
      methods: [{ name: "reference", agent: "empty" }],
      tasks: ["one"],
    },
    state: "done",
    createdAt: at,
    endedAt: at,
  });
  const trial = Trial.parse({
    id: `${id}.one`,
    jobId: id,
    task: "one",
    method: "reference",
    seed: 1,
    state: "done",
    solveRunId: null,
    verifyRunId: null,
    outcome: Outcome.parse({
      execution: "succeeded",
      evaluation: "valid",
      score: id === "older" ? 0 : 1,
      maxScore: 1,
      issues: [],
      cleanup: "done",
    }),
    createdAt: at,
    endedAt: at,
  });
  saved.set(id, { job, trials: [trial] });
}
let failCompare = true,
  legacy = false,
  failCondition = false;
let comparisons = 0,
  detailReads = 0,
  recentReads = 0,
  activeDetails = 0,
  peakDetails = 0;
const requested: string[][] = [];
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: join(output, "cache"),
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
const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url()),
    path = url.pathname;
  if (route.request().method() !== "GET") {
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 405, json: { error: "No mutations in this check" } });
  }
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/benchmarks") return route.fulfill({ json: { benchmarks: [] } });
  if (path === "/api/v1/bench/jobs") {
    recentReads++;
    return route.fulfill({
      json: { jobs: [{ ...saved.get("recent")?.job, summary: [] }], next: null },
    });
  }
  if (path === "/api/v1/bench/compare") {
    comparisons++;
    const ids = (url.searchParams.get("jobs") ?? "").split(",").filter(Boolean);
    requested.push(ids);
    if (failCompare)
      return route.fulfill({ status: 503, json: { error: "Explicit comparison read failure" } });
    const rows = ids.map((id) => saved.get(id));
    if (rows.some((row) => !row))
      return route.fulfill({
        status: 404,
        json: { error: "Explicit missing selected evaluation" },
      });
    const methods = url.searchParams.getAll("method");
    const value = compareJobs(
      rows.filter((row) => row !== undefined).map((row, i) => ({ ...row, method: methods[i] })),
    );
    if (legacy) {
      const { jobs: _jobs, ...old } = value;
      return route.fulfill({ json: old });
    }
    return route.fulfill({ json: { ...value, jobs: rows.map((row) => row?.job) } });
  }
  if (path.startsWith("/api/v1/bench/jobs/")) {
    detailReads++;
    activeDetails++;
    peakDetails = Math.max(peakDetails, activeDetails);
    await setTimeout(30);
    activeDetails--;
    const id = decodeURIComponent(path.slice("/api/v1/bench/jobs/".length));
    if (failCondition && id === "legacy-3")
      return route.fulfill({ status: 503, json: { error: "Explicit condition read failure" } });
    const value = saved.get(id);
    return value
      ? route.fulfill({ json: { ...value, summary: [] } })
      : route.fulfill({ status: 404, json: { error: "Missing fixture job" } });
  }
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
try {
  await page.goto(`${base}/bench/compare?jobs=older,recent,older`);
  await page.getByRole("button", { name: "Remove older from comparison", exact: true }).waitFor();
  await page.getByRole("alert").filter({ hasText: "Explicit comparison read failure" }).waitFor();
  failCompare = false;
  await page.getByRole("button", { name: "Retry comparison", exact: true }).click();
  await page.getByRole("link", { name: saved.get("older")?.job.spec.name, exact: true }).waitFor();
  await page.getByText("Evaluation conditions", { exact: false }).first().waitFor();
  assert.deepEqual(requested.at(-1), ["older", "recent"]);
  assert.equal(detailReads, 0);
  assert.equal(recentReads, 0);
  await page.setViewportSize({ width: 320, height: 900 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(output, "multiple-long-selections.png"), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 960 });
  const status = page.getByRole("region", { name: "comparison read status", exact: true });
  const receipt = await status.locator("time").getAttribute("datetime");
  failCompare = true;
  await page.getByRole("button", { name: "Refresh comparison", exact: true }).click();
  await status.getByRole("alert").waitFor();
  assert.equal(await status.locator("time").getAttribute("datetime"), receipt);
  assert.equal(await page.locator("table.matrix tbody tr").count(), 5);
  failCompare = false;
  await page.getByRole("button", { name: "Remove older from comparison", exact: true }).click();
  await status.getByRole("alert").waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Refresh comparison", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("jobs"), "recent");
  assert.deepEqual(requested.at(-1), ["recent"]);
  assert.equal(
    await page.getByRole("button", { name: "Remove older from comparison", exact: true }).count(),
    0,
  );
  checks.push(
    "Historical selections are removable without the recent-job list; duplicates are read once, failed refresh retains dated results, and bundled saved metadata avoids detail requests",
  );
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page
      .getByRole("region", { name: "Selected evaluations", exact: true })
      .scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `selected-${theme}.png`) });
    await page.getByRole("region", { name: "Evaluation comparison results", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `results-${theme}.png`) });
  }
  await page.getByRole("link", { name: "Choose evaluations", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("sel"), "recent");
  await page.getByRole("heading", { name: "Evaluations", exact: true }).waitFor();
  checks.push(
    "The selection handoff preserves IDs and long names, controls and comparison tables fit 320px light/dark views with keyboard scrolling",
  );
  legacy = true;
  failCondition = true;
  const legacyIds = Array.from({ length: 12 }, (_, i) => `legacy-${i}`);
  await page.goto(`${base}/bench/compare?jobs=${legacyIds.join(",")}`);
  await page.getByRole("alert").filter({ hasText: "Explicit condition read failure" }).waitFor();
  assert(peakDetails <= 6);
  assert.equal(await page.locator("table.matrix tbody tr").count(), 5);
  failCondition = false;
  await page.getByRole("button", { name: "Retry evaluation conditions", exact: true }).click();
  await page.getByText("Evaluation conditions", { exact: false }).first().waitFor();
  assert(peakDetails <= 6);
  checks.push(
    "Legacy comparison replies load saved conditions with at most six concurrent reads and retry failures without hiding valid comparison results",
  );
  legacy = false;
  await page.goto(`${base}/bench/compare?jobs=older,missing`);
  await page
    .getByRole("alert")
    .filter({ hasText: "Explicit missing selected evaluation" })
    .waitFor();
  await page.getByRole("button", { name: "Remove missing from comparison", exact: true }).click();
  await page.getByRole("link", { name: saved.get("older")?.job.spec.name, exact: true }).waitFor();
  assert.deepEqual(requested.at(-1), ["older"]);
  assert.equal(new URL(page.url()).searchParams.get("jobs"), "older");
  checks.push(
    "A deleted selected evaluation remains removable and the remaining comparison recovers without returning to the list",
  );
  const prior = comparisons;
  await page.goto(
    `${base}/bench/compare?jobs=${Array.from({ length: 41 }, (_, i) => `too-many-${i}`).join(",")}`,
  );
  await page.getByRole("alert").filter({ hasText: "Select at most 40 evaluations" }).waitFor();
  assert.equal(comparisons, prior);
  await page.getByRole("button", { name: "Keep first 40 selections", exact: true }).waitFor();
  await page.goto(`${base}/bench/compare`);
  await page.getByRole("heading", { name: "Pick jobs to compare", exact: true }).waitFor();
  assert.equal(comparisons, prior);
  checks.push(
    "Excessive URL selections require explicit correction before fetching, and empty selection has a usable choose-evaluations action",
  );
  const sampleId = `sha256:${"1".repeat(64)}`;
  for (const id of ["older", "recent"]) {
    const row = saved.get(id);
    assert(row?.trials[0]);
    const methods = id === "recent" ? ["candidate", "other"] : ["baseline"];
    row.job.spec = {
      ...row.job.spec,
      seeds: undefined,
      methods: methods.map((name) => ({ name, agent: "policy", policyRef: name })),
      samplePlan: {
        version: 1,
        digest: `sha256:${"2".repeat(64)}`,
        items: [
          {
            sampleId,
            taskId: "one",
            benchmarkProfile: "fixture",
            initialStateId: "0",
            initialStateDigest: `sha256:${"3".repeat(64)}`,
            environmentSeed: 0,
            policySeed: 0,
            repetition: 0,
          },
        ],
      },
    };
    const trial = row.trials[0];
    row.trials = methods.map((method) =>
      Trial.parse({
        ...trial,
        id: `${id}.${method}`,
        seed: undefined,
        sampleRef: sampleId,
        method,
        outcome: {
          ...trial.outcome,
          evaluation: method === "other" ? "invalid" : "valid",
          score: method === "other" ? null : method === "baseline" ? 1 : 0,
        },
      }),
    );
  }
  const history = `${base}/bench/compare?jobs=older,recent&baselineJob=older&baselineMethod=baseline&targetJob=recent&targetMethod=candidate&change=regressed`;
  await page.goto(history);
  const columns = page.locator("table.matrix th a");
  await columns.first().waitFor();
  assert.equal(await columns.count(), 2);
  await page.getByText("Mean (paired, 1)", { exact: true }).waitFor();
  await page.getByRole("cell", { name: "one", exact: true }).waitFor();
  await page.getByRole("button", { name: "Compare all configurations" }).click();
  await page.getByText("Mean (paired, 0)", { exact: true }).waitFor();
  assert.equal(await columns.count(), 3);
  await page.getByRole("combobox", { name: "Tasks", exact: true }).selectOption("regressed");
  await page.getByRole("cell", { name: "one", exact: true }).waitFor({ state: "detached" });
  await page.goto(history);
  await page.getByRole("button", { name: "Remove older from comparison" }).click();
  await columns.first().waitFor();
  assert.equal(new URL(page.url()).search, "?jobs=recent");
  assert.equal(await columns.count(), 2);
  await page.goto(history.replace("&targetMethod=candidate", ""));
  await page.getByRole("alert").filter({ hasText: "configuration link" }).waitFor();
  assert.equal(await columns.count(), 0);
  checks.push(
    "History comparisons preserve the requested pair despite an invalid third method. Explicitly expanding or removing a selection resets the pair, and incomplete links show an error.",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, errors, detailReads, peakDetails }, null, 2),
  );
  console.log(JSON.stringify({ output, checks, peakDetails }));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), checks, errors, unexpected }, null, 2),
  );
  console.error(`Evaluation comparison browser failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
