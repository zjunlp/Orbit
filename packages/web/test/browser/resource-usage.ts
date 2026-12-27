// Real Chromium; synthetic API/Run records with production advice. No GPU/Docker/model.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Route } from "playwright-core";
import { createServer } from "vite";
import { buildReport, summarize } from "../../../orbit/src/bench/summary.ts";
import { usageRow, usageRows } from "../../../orbit/src/bench/usage.ts";
import { BenchJob, BenchReportVersion, Run, Trial } from "../../../orbit/src/contracts/index.ts";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-resource-usage-browser-"));
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
let requests = 0;
let fail = true;
const source = BenchJob.parse({
  id: "usage-job",
  spec: {
    benchmark: "fixture-bench",
    tasks: ["task-1"],
    methods: [{ name: "agent", agent: "codex", auth: "p" }],
    seeds: 1,
    options: {},
  },
  state: "done",
  createdAt: "2026-11-20T00:00:00Z",
  endedAt: "2026-11-20T00:05:00Z",
});
const requested = { gpus: 2, cpus: 1, memGB: 2, gpuMemGB: 8, gpuReservationGB: 4 };
const rows = Array.from({ length: 8 }, (_, i) => {
  const base = conversationRun(`usage-${i}`);
  const run = Run.parse({
    ...base,
    spec: { ...base.spec, resources: requested },
    usage: {
      samples: 3,
      peakMemGB: 1,
      peakCpus: 1,
      meanCpus: 1,
      peakGpuMemGB: 12,
      ...(i === 7 ? {} : { peakGpuMemPerCardGB: 6 }),
    },
  });
  return usageRow(i === 7 ? "last-unmeasured-card" : `task-${i + 1}`, requested, [run]);
});
const failedRuns = ["failed-a", "failed-b"].map((id) =>
  Run.parse({
    ...conversationRun(id),
    state: "failed",
    exitCode: 1,
    reason: "Synthetic early setup failure",
    usage: { samples: 2, peakMemGB: 0.1, peakCpus: 0.1, meanCpus: 0.1, peakGpuMemGB: null },
  }),
);
rows.push(usageRow("ram-evidence-incomplete", { gpus: 0, memGB: 64 }, failedRuns));
const provenanceRun = Run.parse({
  ...failedRuns[0],
  id: "latest-finished-solve",
  state: "succeeded",
  reason: null,
  exitCode: 0,
  spec: {
    image: "synthetic",
    command: ["true"],
    resources: { gpus: 1, memGB: 1, cpus: 0.5, gpuMemGB: 1, gpuReservationGB: 1 },
    timeoutMin: 10,
  },
  startedAt: "2026-12-02T00:00:00Z",
  endedAt: "2026-12-02T00:01:00Z",
  usage: {
    samples: 3,
    peakMemGB: 0.1,
    peakCpus: 0.1,
    meanCpus: 0.1,
    peakGpuMemGB: 0.1,
    peakGpuMemPerCardGB: 0.1,
  },
});
rows.push(
  ...usageRows(
    [
      {
        job: source,
        trials: [
          Trial.parse({
            id: "provenance.1",
            jobId: source.id,
            task: "request-provenance",
            method: source.spec.methods[0]?.name,
            seed: 1,
            state: "done",
            solveRunId: provenanceRun.id,
            verifyRunId: null,
            outcome: null,
            createdAt: provenanceRun.createdAt,
            endedAt: provenanceRun.endedAt,
          }),
        ],
      },
    ],
    () => provenanceRun,
  ),
);

const serviceRequest = { gpus: 0, cpus: 0.25, memGB: 0.125, timeoutMin: 10 };
const serviceRun = Run.parse({
  ...provenanceRun,
  id: "service-sizing-run",
  spec: {
    image: "synthetic",
    command: ["true"],
    resources: { gpus: 0, cpus: 0.25, memGB: 0.125 },
    timeoutMin: 10,
    services: [{ name: "worker", image: "synthetic", cpus: 1, memGB: 1 }],
  },
  usage: { samples: 3, peakMemGB: 0.25, peakCpus: 0.8, meanCpus: 0.7, peakGpuMemGB: null },
});
rows.push(usageRow("service-sizing", serviceRequest, [serviceRun]));

const historyRequest = { gpus: 0, cpus: 0.5, memGB: 8, timeoutMin: 240 };
const oldOom = Run.parse({
  ...provenanceRun,
  id: "older-memory-failure",
  state: "failed",
  exitCode: 137,
  spec: {
    image: "synthetic",
    command: ["true"],
    resources: { gpus: 0, cpus: 0.5, memGB: 1 },
    timeoutMin: 60,
  },
  usage: {
    samples: 2,
    peakMemGB: 0.1,
    peakCpus: 0.1,
    meanCpus: 0.1,
    peakGpuMemGB: null,
    oomKilled: true,
    oomKills: 1,
  },
});
const oldTimeout = Run.parse({
  ...provenanceRun,
  id: "older-timeout",
  state: "failed",
  exitCode: 137,
  reason: "timeout after 60 min",
  spec: { ...oldOom.spec, resources: { ...oldOom.spec.resources, memGB: 8 } },
  usage: { samples: 2, peakMemGB: 0.1, peakCpus: 0.1, meanCpus: 0.1, peakGpuMemGB: null },
});
const latestBudget = Run.parse({
  ...provenanceRun,
  id: "larger-current-budget",
  spec: { ...oldOom.spec, resources: { gpus: 0, cpus: 0.5, memGB: 8 }, timeoutMin: 240 },
  usage: { samples: 2, peakMemGB: 0.1, peakCpus: 0.1, meanCpus: 0.1, peakGpuMemGB: null },
});
rows.push(usageRow("historical-failures", historyRequest, [oldOom, oldTimeout, latestBudget]));
rows.push(
  usageRow("unsampled-timeout", { gpus: 0, timeoutMin: 60 }, [{ ...oldTimeout, usage: null }]),
);

const firstReading = Run.parse({
  ...provenanceRun,
  id: "first-reading",
  usage: {
    samples: 0,
    memorySamples: 1,
    gpuSamples: 1,
    peakMemGB: 0.1,
    peakCpus: 0,
    meanCpus: 0,
    peakGpuMemGB: 0.1,
    peakGpuMemPerCardGB: 0.1,
  },
});
const initialized = Run.parse({
  ...firstReading,
  id: "initialized",
  usage: {
    samples: 0,
    memorySamples: 0,
    gpuSamples: 0,
    peakMemGB: 0,
    peakCpus: 0,
    meanCpus: 0,
    peakGpuMemGB: null,
  },
});
rows.push(usageRow("coverage-first-reading", firstReading.spec.resources, [firstReading]));
rows.push(
  usageRow("coverage-mixed", firstReading.spec.resources, [
    firstReading,
    initialized,
    { ...initialized, id: "no-usage", usage: null },
  ]),
);
rows.push(
  usageRow("coverage-unobserved-oom", initialized.spec.resources, [
    Run.parse({
      ...initialized,
      state: "failed",
      exitCode: 137,
      usage: { ...initialized.usage, oomKilled: true, oomKills: 1 },
    }),
  ]),
);
const {
  totalRuns: _total,
  memoryMeasuredRuns: _memory,
  cpuMeasuredRuns: _cpu,
  ...legacy
} = usageRow("coverage-old-server", firstReading.spec.resources, [firstReading]);
rows.push(legacy);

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
const context = await browser.newContext({
  viewport: { width: 1280, height: 1000 },
  permissions: ["clipboard-read", "clipboard-write"],
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (route.request().method() !== "GET") {
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 400, json: { error: "Unexpected mutation" } });
  }
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path.endsWith("/reports")) return route.fulfill({ json: { reports: [] } });
  if (path === "/api/v1/bench/usage") {
    requests++;
    if (fail)
      return route.fulfill({ status: 503, json: { error: "Synthetic telemetry unavailable" } });
    const id = url.searchParams.get("jobs");
    return route.fulfill({ json: { jobs: [id], rows: id === "empty-usage" ? [] : rows } });
  }
  if (path === "/api/v1/bench/jobs/usage-fixture" || path === "/api/v1/bench/jobs/empty-usage")
    return route.fulfill({
      json: { job: { ...source, id: path.split("/").at(-1) }, trials: [], summary: [] },
    });
  unexpected.push(`${route.request().method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  const base = `http://127.0.0.1:${address.port}`;
  await page.goto(`${base}/bench/usage-fixture`);
  const panel = page.locator(".resource-usage");
  await panel.waitFor();
  assert.equal(requests, 0);
  await panel.locator("summary").focus();
  await page.keyboard.press("Enter");
  await panel.getByRole("alert").filter({ hasText: "Synthetic telemetry unavailable" }).waitFor();
  fail = false;
  await panel.getByRole("button", { name: "Retry usage", exact: true }).click();
  await panel.getByRole("heading", { name: "task-1", exact: true }).waitFor();
  assert.equal(await panel.locator("article").count(), 5);
  const loadedAt = await panel.locator(".read-status time").getAttribute("datetime");
  assert(loadedAt);
  const task = panel.locator("article").first();
  assert.match((await task.textContent()) ?? "", /Shared reservation \(GiB\/card\): 4 → 8/);
  assert.equal(await task.getByText("12 GiB", { exact: true }).count(), 1);
  assert.equal(await task.getByText("6 GiB", { exact: true }).count(), 1);
  await panel.getByRole("button", { name: "Copy sizing command", exact: true }).click();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    "orbit bench usage 'usage-fixture' --suggest",
  );
  checks.push(
    "Usage loads on demand; failed reads retry; total/card peaks and shared-budget advice come from production logic; command copy is exact",
  );
  await panel.getByRole("button", { name: "Next tasks", exact: true }).click();
  await panel.getByRole("heading", { name: "last-unmeasured-card", exact: true }).waitFor();
  await panel
    .getByRole("searchbox", { name: "Find a task", exact: true })
    .fill("  LAST-UNMEASURED  ");
  assert.equal(await panel.locator("article").count(), 1);
  await panel.getByText("Unknown", { exact: true }).waitFor();
  await panel.getByText("0 of 1 finished runs", { exact: true }).waitFor();
  assert.equal(await panel.getByText("Suggested changes", { exact: true }).count(), 0);
  checks.push(
    "All tasks are reachable, search trims and ignores case, and old multi-card totals never become invented per-card advice",
  );
  fail = true;
  await panel.getByRole("button", { name: "Refresh usage", exact: true }).click();
  await panel.getByRole("alert").filter({ hasText: "Showing the last loaded usage" }).waitFor();
  assert.equal(await panel.locator("article").count(), 1);
  assert.equal(await panel.locator(".read-status time").getAttribute("datetime"), loadedAt);
  fail = false;
  await panel.getByRole("button", { name: "Retry usage", exact: true }).click();
  await panel.getByRole("alert").waitFor({ state: "detached" });
  checks.push(
    "Refresh failure retains the last measurements and search; retry recovers without any mutation",
  );
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("task-1");
  await page.locator(".toast").waitFor({ state: "detached" });
  await panel.screenshot({ path: join(output, "desktop.png") });
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await panel.scrollIntoViewIfNeeded();
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await panel.locator("article").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `mobile-${theme}.png`) });
  }
  checks.push("Resource measurements and advice fit both mobile themes");
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("ram-evidence");
  await panel.getByRole("heading", { name: "ram-evidence-incomplete", exact: true }).waitFor();
  await panel.getByText("RAM reduction withheld:", { exact: false }).waitFor();
  assert.equal(await panel.getByText("Suggested changes", { exact: true }).count(), 0);
  assert.match((await panel.locator("article").textContent()) ?? "", /0.1 \/ 64 GiB/);
  await panel.locator("article").scrollIntoViewIfNeeded();
  assert(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  await page.screenshot({ path: join(output, "ram-evidence-mobile.png") });
  checks.push(
    "Failed low-memory attempts retain the requested budget and explain withheld RAM reduction on mobile",
  );
  await panel
    .getByRole("searchbox", { name: "Find a task", exact: true })
    .fill("request-provenance");
  await panel
    .getByText("Request baseline: latest finished solve Run latest-finished-solve", {
      exact: false,
    })
    .waitFor();
  assert(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  await panel.locator("article").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "request-provenance-mobile.png") });
  await panel
    .getByText("No changes suggested from available measurements.", { exact: true })
    .waitFor();
  assert.equal(await panel.getByText("Suggested changes", { exact: true }).count(), 0);
  assert.match((await panel.locator("article").textContent()) ?? "", /0.1 \/ 0.5/);
  assert.match((await panel.locator("article").textContent()) ?? "", /1 \/ 10 min/);
  checks.push(
    "Request provenance and adequate small budgets remain visible without rounding-only increases on mobile",
  );
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("service-sizing");
  await panel.getByRole("heading", { name: "service-sizing", exact: true }).waitFor();
  await panel.getByText("CPU/RAM peaks include services", { exact: false }).waitFor();
  assert.equal(await panel.getByText("Suggested changes", { exact: true }).count(), 0);
  await panel.getByText("RAM total / main request", { exact: true }).waitFor();
  await panel.getByText("CPU total / main request", { exact: true }).waitFor();
  assert.match((await panel.locator("article").textContent()) ?? "", /0.25 \/ 0.125 GiB/);
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await panel.locator("article").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "service-sizing-mobile.png") });
  checks.push("Aggregate service use remains visible without false main-container CPU/RAM advice");
  await panel
    .getByRole("searchbox", { name: "Find a task", exact: true })
    .fill("historical-failures");
  await panel.getByText("largest affected timeout 60 min", { exact: false }).waitFor();
  await panel.getByText("largest affected main limit 1 GiB", { exact: false }).waitFor();
  await panel
    .getByText("current RAM request already exceeds the affected limits", { exact: true })
    .waitFor();
  assert.equal(await panel.getByText("Suggested changes", { exact: true }).count(), 0);
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await panel.locator("article").scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "historical-failures-mobile.png") });
  checks.push(
    "Historical failure limits remain visible without repeatedly increasing larger current budgets",
  );
  await panel
    .getByRole("searchbox", { name: "Find a task", exact: true })
    .fill("unsampled-timeout");
  await panel.getByText("no measured runs", { exact: true }).waitFor();
  await panel.getByText("Suggested changes", { exact: true }).waitFor();
  await panel.getByText("Timeout (min):", { exact: false }).waitFor();
  assert.match((await panel.locator("article").textContent()) ?? "", /120/);
  checks.push(
    "Deadline evidence supports timeout advice while unavailable resource measurements remain unknown",
  );
  const evidence = (label: string) =>
    panel
      .locator(".resource-usage-values > div")
      .filter({
        has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }),
      })
      .locator("dd");
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("coverage-first");
  await panel.getByText("1 of 1 finished runs sampled", { exact: true }).waitFor();
  assert.equal(await evidence("RAM evidence").textContent(), "1 of 1 finished runs");
  assert.equal(await evidence("CPU evidence").textContent(), "0 of 1 finished runs");
  assert.equal(await evidence("Per-card evidence").textContent(), "1 of 1 finished runs");
  assert.equal(await evidence("CPU total / main request").textContent(), "Unknown / 0.5");
  assert.equal(await evidence("RAM total / main request").textContent(), "0.1 / 1 GiB");
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("coverage-mixed");
  await panel.getByText("1 of 3 finished runs sampled", { exact: true }).waitFor();
  assert.equal(await evidence("RAM evidence").textContent(), "1 of 3 finished runs");
  assert.equal(await evidence("CPU evidence").textContent(), "0 of 3 finished runs");
  assert.equal(await evidence("Per-card evidence").textContent(), "1 of 3 finished runs");
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await panel.locator("article").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(output, `coverage-${theme}.png`) });
  }
  checks.push(
    "RAM/GPU first readings stay valid before a CPU interval; mixed coverage includes every finished attempt and fits 320px themes",
  );
  await panel
    .getByRole("searchbox", { name: "Find a task", exact: true })
    .fill("coverage-unobserved");
  await panel.getByText("0 of 1 finished runs sampled", { exact: true }).waitFor();
  assert.equal(await evidence("RAM total / main request").textContent(), "Unknown / 1 GiB");
  await panel.getByText("RAM (GiB): 1 → 2", { exact: true }).waitFor();
  await panel.getByText("no measured runs", { exact: true }).waitFor();
  await panel.getByRole("searchbox", { name: "Find a task", exact: true }).fill("coverage-old");
  await panel.getByText("1 usage records; total unknown", { exact: true }).waitFor();
  assert.equal(await evidence("RAM evidence").textContent(), "Unknown");
  assert.equal(await evidence("CPU evidence").textContent(), "Unknown");
  assert.equal(await evidence("Per-card evidence").textContent(), "1 of unknown finished runs");
  checks.push(
    "Unsampled OOM retains failure-budget advice; old servers keep unknown coverage explicit",
  );
  await page.goto(`${base}/bench/empty-usage`);
  await page.locator(".resource-usage > summary").click();
  await panel.getByText("Empty and oracle controls are excluded.", { exact: false }).waitFor();
  assert.equal(await panel.getByRole("searchbox").count(), 0);
  assert.equal(await page.locator(".resource-usage article").count(), 0);
  checks.push("Changing evaluation clears old evidence and shows the empty-state explanation");

  // A successful retry can replace a rescored trial while the tab is hidden.
  const original = conversationJob().trials[0];
  assert(original?.outcome);
  const measurements = provenanceRun.usage;
  assert(measurements);
  const trial = Trial.parse({
    ...original,
    jobId: source.id,
    method: "agent",
    task: "task-1",
    solveRunId: "first",
    outcome: { ...original.outcome, evaluation: "invalid", score: null },
  });
  assert(trial.outcome);
  trial.history = [{ verifyRunId: "first-check", outcome: trial.outcome, endedAt: trial.endedAt }];
  const usage = () =>
    usageRows([{ job: source, trials: [trial] }], (id) => ({
      ...provenanceRun,
      id,
      spec: { ...provenanceRun.spec, resources: { gpus: 0, cpus: 1, memGB: 8, devices: [] } },
      usage: { ...measurements, peakMemGB: id === "first" ? 1 : 7 },
    }));
  const oldRows = usage();
  const version = (revision: number, reason: "rescore" | "consolidate") =>
    BenchReportVersion.parse(buildReport(source, [trial], reason, revision, source.createdAt));
  const reports = [version(1, "rescore")];
  await page.route("**/api/v1/bench/jobs/usage-job/reports?view=versions", (route) =>
    route.fulfill({ json: { reports } }),
  );
  await page.route("**/api/v1/bench/jobs/usage-job", (route) =>
    route.fulfill({
      json: { job: source, trials: [trial], summary: summarize(["agent"], [trial]) },
    }),
  );
  const usageUrl = "**/api/v1/bench/usage?jobs=usage-job";
  let automaticReads = 0;
  await page.route(usageUrl, (route) => {
    automaticReads++;
    return route.fulfill({ json: { jobs: [source.id], rows: usage() } });
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  const visible = (state: DocumentVisibilityState) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    }, state);
  await page.goto(`${base}/bench/usage-job`);
  const picker = page.getByLabel("Report version");
  await picker.locator('option[value="1"]').waitFor({ state: "attached" });
  await panel.locator("summary").click();
  await panel.getByText("1 of 1 finished runs sampled").waitFor();
  const search = panel.getByRole("searchbox", { name: "Find a task" });
  await search.fill("task-1");
  const held = Promise.withResolvers<Route>();
  await page.route(usageUrl, (route) => held.resolve(route), { times: 1 });
  await panel.getByRole("button", { name: "Refresh usage" }).click();
  const stale = await held.promise;
  await visible("hidden");
  trial.priorAttempts = [
    {
      solveRunId: trial.solveRunId,
      verifyRunId: trial.verifyRunId,
      outcome: trial.outcome,
      history: trial.history,
    },
  ];
  trial.solveRunId = "retry";
  trial.verifyRunId = "retry-check";
  trial.history = [];
  trial.outcome = { ...original.outcome, score: 1 };
  reports.push(version(2, "consolidate"));
  await page.clock.fastForward(120_000);
  assert.equal(automaticReads, 1);
  assert.equal(await picker.locator('option[value="2"]').count(), 0);
  await visible("visible");
  await page.getByText("Attempt 2 · Scoring 1").waitFor();
  await panel.getByText("2 of 2 finished runs sampled").waitFor();
  await picker.locator('option[value="2"]').waitFor({ state: "attached" });
  await stale.fulfill({ json: { jobs: [source.id], rows: oldRows } }).catch(() => {});
  trial.history = [
    { verifyRunId: trial.verifyRunId, outcome: trial.outcome, endedAt: trial.endedAt },
  ];
  trial.verifyRunId = "second-check";
  reports.push(version(3, "rescore"));
  await page.clock.fastForward(31_000);
  await page.getByText("Attempt 2 · Scoring 2").waitFor();
  await picker.locator('option[value="3"]').waitFor({ state: "attached" });
  assert.equal(automaticReads, 2);
  assert.equal(await search.inputValue(), "task-1");
  assert.equal(await evidence("RAM total / main request").textContent(), "7 / 8 GiB");
  await panel.getByText("RAM (GiB): 8 → 12", { exact: true }).waitFor();
  await panel.locator("summary").click();
  await search.waitFor({ state: "detached" });
  await page.clock.fastForward(61_000);
  assert.equal(automaticReads, 2);
  checks.push(
    "Consolidation refreshes retained solves and report versions without losing search; stale reads, scoring and closed panels do not replace usage",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        evidence:
          "Real Chromium, synthetic API and Run records, production usageRow; no GPU/Docker/model",
        checks,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`Resource usage browser failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
