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
      methods: [{ name: "reference", agent: "empty", model: id === "older" ? "first" : "second" }],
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
const validators: (string | undefined)[] = [];
let revision = 0;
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
    const sent = route.request().headers()["if-none-match"];
    validators.push(sent);
    if (failCompare)
      return route.fulfill({ status: 503, json: { error: "Explicit comparison read failure" } });
    const rows = ids.map((id) => saved.get(id));
    if (rows.some((row) => !row))
      return route.fulfill({
        status: 404,
        json: { error: "Explicit missing selected evaluation" },
      });
    const tag = revision ? `W/"synthetic-${revision}-${ids.join("-")}"` : undefined;
    if (tag && tag === sent) return route.fulfill({ status: 304, headers: { ETag: tag } });
    const value = compareJobs(rows.filter((row) => row !== undefined));
    if (legacy) {
      const { jobs: _jobs, ...old } = value;
      return route.fulfill({ json: old });
    }
    return route.fulfill({
      headers: tag ? { ETag: tag } : {},
      json: { ...value, jobs: rows.map((row) => row?.job) },
    });
  }
  if (path.startsWith("/api/v1/bench/jobs/")) {
    if (url.search !== "?view=job") unexpected.push(path + url.search);
    detailReads++;
    activeDetails++;
    peakDetails = Math.max(peakDetails, activeDetails);
    await setTimeout(30);
    activeDetails--;
    const id = decodeURIComponent(path.slice("/api/v1/bench/jobs/".length));
    if (failCondition && id === "legacy-3")
      return route.fulfill({ status: 503, json: { error: "Explicit condition read failure" } });
    if (failCondition && id === "legacy-4")
      return route.fulfill({ json: { job: saved.get("recent")?.job } });
    const value = saved.get(id);
    if (id === "legacy-4" && value) return route.fulfill({ json: { job: value.job } });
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
  await page.getByText("Setup differences (1) · Model").click();
  await page.getByText("first → second").waitFor();
  await page.getByText("1 of 1 tasks shared by all setups").waitFor();
  await page.getByText("1 paired · CI unavailable").waitFor();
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
  await page.getByRole("alert").filter({ hasText: "legacy-4: The returned evaluation" }).waitFor();
  assert(peakDetails <= 6);
  assert.equal(detailReads, legacyIds.length);
  assert.equal(await page.locator("table.matrix tbody tr").count(), 5);
  failCondition = false;
  await page.getByRole("button", { name: "Retry evaluation conditions", exact: true }).click();
  await page
    .getByRole("link", { name: saved.get("legacy-4")?.job.spec.name, exact: true })
    .waitFor();
  assert.equal(detailReads, 2 * legacyIds.length);
  assert(peakDetails <= 6);
  checks.push(
    "Legacy comparisons accept Job-only and full replies, reject mismatched IDs and retry with at most six concurrent reads while keeping valid results",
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
  const recent = saved.get("recent");
  assert(recent?.trials[0]);
  recent.trials[0].outcome = null;
  await page.goto(`${base}/bench/compare?jobs=older,recent`);
  await page
    .getByText("No task has a valid value for this metric in both selected setups.")
    .waitFor();
  await page.getByText("0 of 1 tasks shared by all setups").waitFor();
  assert.equal(await page.locator(".delta").count(), 0);
  checks.push("Setup differences, per-pair counts and missing shared results are explicit");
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

  // The display key of the later Sweep changes when the earlier one is removed.
  const ids = ["older", "legacy-0", "legacy-1", "legacy-2"];
  for (const id of ids) {
    const record = saved.get(id);
    assert(record);
    record.job.spec.name = id === "legacy-0" || id === "legacy-1" ? "Sweep" : id;
  }
  const compare = `${base}/bench/compare?jobs=${ids.slice(0, 3).join(",")}`;
  await page.goto(compare);
  const baseline = page.getByRole("combobox", { name: "Baseline" });
  const target = page.getByRole("combobox", { name: "Compare with" });
  const filter = page.getByRole("combobox", { name: "Tasks" });
  const matrix = page.locator("table.matrix");
  const delta = page.locator(".comparison-counts");
  await baseline.selectOption("legacy-1/reference");
  assert.equal(await target.inputValue(), "older/reference");
  await target.selectOption("Sweep/reference");
  assert.equal(new URL(page.url()).searchParams.get("targetJob"), "legacy-0");
  await target.selectOption("older/reference");
  await filter.selectOption("regressed");
  assert.match(await delta.innerText(), /-100\.0 pt/);
  const remove = page.getByRole("button", { name: "Remove legacy-0 from comparison" });
  await remove.click();
  await matrix.getByText("one", { exact: true }).waitFor();
  assert.equal(await baseline.inputValue(), "Sweep/reference");
  assert.equal(await target.inputValue(), "older/reference");
  assert.match(await delta.innerText(), /-100\.0 pt/);
  assert.equal(new URL(page.url()).searchParams.get("baselineJob"), "legacy-1");
  await page.goBack();
  await remove.waitFor();
  assert.equal(await baseline.inputValue(), "legacy-1/reference");
  await page.goForward();
  await remove.waitFor({ state: "hidden" });
  await baseline.selectOption("older/reference");
  assert.equal(await target.inputValue(), "Sweep/reference");
  assert.match(await delta.innerText(), /\+100\.0 pt/);
  await matrix.getByText("No tasks match these filters.").waitFor();
  await page.goto(`${compare}&baselineJob=legacy-1&baselineMethod=missing`);
  await page.getByRole("alert").filter({ hasText: "unavailable or identical" }).waitFor();
  assert.equal(await matrix.count(), 0);
  await page.getByRole("button", { name: "Use available setups" }).click();
  await matrix.waitFor();
  checks.push(
    "A same-name removal and history traversal preserve direction; missing setups require an explicit reset",
  );

  const tasks = Array.from({ length: 2001 }, (_, i) => `sample-${String(i).padStart(4, "0")}`);
  for (const id of ids) {
    const record = saved.get(id);
    const original = record?.trials[0];
    assert(record && original?.outcome);
    record.job.spec.tasks = tasks;
    record.trials = tasks.map((task) => ({ ...original, id: `${id}.${task}`, task }));
  }
  revision = 1;
  await page.goto(`${base}/bench/compare?jobs=${ids.join(",")}&change=improved`);
  const pages = page.getByRole("navigation", { name: "Task pages" });
  await pages.getByText("1–50 of 2001 tasks").waitFor();
  const totals = await delta.innerText();
  assert.match(totals, /2001 of 2001 tasks shared/);
  assert.equal(await matrix.locator("tbody a").count(), 200);
  await page.setViewportSize({ width: 320, height: 720 });
  assert(await pages.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await pages.getByRole("combobox").selectOption("41");
  await pages.getByText("2001–2001 of 2001 tasks").waitFor();
  assert.equal(await matrix.locator("tbody a").count(), 4);
  assert.match(
    (await matrix.locator("tbody a").first().getAttribute("href")) ?? "",
    /task=sample-2000&method=reference/,
  );
  await page.reload();
  await matrix.getByText("sample-2000").waitFor();
  assert.equal(validators.at(-1), undefined);
  const refresh = async (expected: number, action = "Refresh comparison") => {
    const response = page.waitForResponse((r) => r.url().includes("/bench/compare?jobs="));
    await status.getByRole("button", { name: action }).click();
    assert.equal((await response).status(), expected);
  };
  const initialTime = await status.locator("time").getAttribute("datetime");
  await refresh(304);
  await page.waitForFunction(
    (previous) =>
      document
        .querySelector('[aria-label="comparison read status"] time')
        ?.getAttribute("datetime") !== previous,
    initialTime,
  );
  const updatedTime = await status.locator("time").getAttribute("datetime");
  failCompare = true;
  await refresh(503);
  await delta.getByText("Last loaded results").waitFor();
  assert.equal(await status.locator("time").getAttribute("datetime"), updatedTime);
  failCompare = false;
  await refresh(304, "Retry comparison");
  await delta.getByText("Current results").waitFor();
  assert.equal(await status.getByRole("alert").count(), 0);
  await matrix.getByText("sample-2000").waitFor();
  assert.equal(await delta.innerText(), totals);
  const search = page.getByRole("searchbox", { name: "Find task" });
  await search.fill("SAMPLE-0002");
  await matrix.getByText("sample-0002").waitFor();
  assert.equal(await pages.count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("page"), null);
  assert.equal(await delta.innerText(), totals);
  await filter.selectOption("regressed");
  await matrix.getByText("No tasks match these filters.").waitFor();
  assert.equal(await delta.innerText(), totals);
  await search.clear();
  await filter.selectOption("all");
  await pages.getByText("1–50 of 2001 tasks").waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  checks.push(
    "A 2,001-task comparison keeps one page of task links with full statistics, search and deep links at 320 px",
  );
  const changed = saved.get("legacy-0")?.trials[0];
  assert(changed?.outcome);
  changed.outcome = { ...changed.outcome, score: 0 };
  revision++;
  await refresh(200);
  await filter.selectOption("unchanged");
  await matrix.getByText("sample-0000").waitFor();
  assert.equal(await matrix.locator("tbody a").count(), 4);
  await page.getByRole("button", { name: "Remove legacy-2 from comparison" }).click();
  await matrix.getByText("sample-0000").waitFor();
  assert.equal(await matrix.locator("tbody a").count(), 3);
  assert.equal(validators.at(-1), undefined);
  checks.push(
    "Conditional reads retain the last task and recover after failure. A new score replaces it and a selection change drops the validator",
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
