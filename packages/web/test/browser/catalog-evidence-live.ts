// Actual daemon, tutorial Docker calibration and built Web. No HTTP or execution doubles.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type Browser, chromium } from "playwright-core";
import { OrbitClient } from "../../../orbit/src/client/index.ts";
import { orbitPaths } from "../../../orbit/src/config/paths.ts";
import { startDaemon } from "../../../orbit/src/daemon/server.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-catalog-evidence-live-"));
const cli = fileURLToPath(new URL("../../../orbit/src/bin.ts", import.meta.url));
const daemon = await startDaemon(orbitPaths({ ORBIT_HOME: join(output, "home") }), {
  port: 0,
  self: [process.execPath, cli],
});
const client = new OrbitClient({ url: daemon.url, token: daemon.token, pid: process.pid });
let browser: Browser | undefined;
let jobId: string | undefined;
const checks: string[] = [],
  errors: string[] = [];
try {
  assert((await client.doctor()).ok);
  await client.resources();
  const created = await client.benchInit({
    name: "catalog-tutorial",
    directory: join(output, "tutorial"),
    template: "adapter",
  });
  const definition =
    created.definition ??
    JSON.parse(await readFile(join(created.directory, "benchmark.json"), "utf8"));
  const original = await client.benchmarkPut(
    {
      ...definition,
      labels: { identity: { id: "catalog-tutorial", name: "Synthetic calibration fixture" } },
    },
    { createOnly: true },
  );
  const job = await client.benchCalibrate({
    benchmark: original.name,
    tasks: ["addition"],
    seeds: 2,
    rescore: true,
  });
  jobId = job.id;
  const deadline = Date.now() + 240000;
  let detail = await client.benchJob(job.id);
  while (detail.calibration?.phase !== "done") {
    assert(Date.now() < deadline, "Tutorial calibration did not finish within four minutes");
    await setTimeout(500);
    detail = await client.benchJob(job.id);
  }
  assert.equal(detail.calibration.calibrated, true);
  assert.equal(detail.trials.length, 4);
  assert(detail.trials.every((trial) => trial.outcome?.evaluation === "valid"));
  const initial = (await client.benchCatalog()).entries[0];
  assert.equal(initial?.calibrations[0]?.job, job.id);
  assert.deepEqual(initial?.setupEvidence, { matchingJobs: 1, otherJobs: 0, unknownJobs: 0 });
  checks.push(
    "Real empty/oracle tutorial calibration runs through isolated Docker solve/verify phases and provides matching saved-registration evidence",
  );

  browser = await chromium.launch({
    ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (error) => errors.push(error.message));
  const login = await client.loginCode();
  await page.goto(
    `${daemon.url}/login?code=${encodeURIComponent(login.code)}&next=${encodeURIComponent("/benchmarks?mode=local")}`,
  );
  await page.getByRole("article").getByText("Sample calibrated", { exact: true }).waitFor();
  await client.benchmarkPut({ ...original, config: { revision: "replacement" } });
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await page.getByRole("article").getByText("Not calibrated", { exact: true }).waitFor();
  const history = page.getByRole("complementary", { name: "Other saved evaluations" });
  await history.getByText(/1 evaluation with other settings/).waitFor();
  const changed = (await client.benchCatalog()).entries[0];
  assert.deepEqual(changed?.calibrations, []);
  assert.equal(changed?.jobs, 1);
  assert.deepEqual(changed?.setupEvidence, { matchingJobs: 0, otherJobs: 1, unknownJobs: 0 });
  assert.equal((await client.benchJob(job.id)).calibration?.calibrated, true);
  await page.locator(".benchmark-task-count b").filter({ hasText: "1" }).waitFor();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await history.scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `history-${theme}.png`) });
  }
  await history.getByRole("link", { name: "View evaluation history", exact: true }).click();
  await page.getByRole("link", { name: `calibrate ${original.name}`, exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("q"), original.name);
  checks.push(
    "Replacing registered settings removes the current calibration badge while retaining the original passing report, saved-history count and working Web history link; 320px light/dark layouts fit",
  );

  await client.benchmarkPut(original);
  await client.benchLabel(original.name, {
    identity: { id: "catalog-tutorial", name: "Renamed tutorial" },
  });
  const restored = (await client.benchCatalog()).entries[0];
  assert.equal(restored?.calibrations[0]?.job, job.id);
  assert.deepEqual(restored?.setupEvidence, { matchingJobs: 1, otherJobs: 0, unknownJobs: 0 });
  assert.equal((await client.benchJobs()).length, 1);
  const runs = await client.list();
  assert.equal(runs.length, 12);
  assert(detail.trials.every((trial) => trial.history.length === 1));
  assert(
    runs.every(
      (run) =>
        run.state === "succeeded" && run.cleanup === "done" && Boolean(run.lease?.releasedAt),
    ),
  );
  assert.deepEqual((await client.ledger()).leases, []);
  checks.push(
    "Returning to the same registered settings and editing labels restores matching evidence without another evaluation; all twelve task-created Docker Runs completed and released their leases",
  );
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        checks,
        job: job.id,
        scope: "Synthetic tutorial only; not native benchmark validation or a model/GPU experiment",
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await writeFile(join(output, "failure.txt"), String(error));
  console.error(`Validation artifacts retained: ${output}`);
  throw error;
} finally {
  try {
    if (jobId) {
      const job = await client.benchJob(jobId);
      if (job.job.state === "running") await client.benchCancel(jobId);
    }
    for (const run of await client.list()) {
      if (!["succeeded", "failed", "cancelled"].includes(run.state)) await client.cancel(run.id);
    }
    const cleanupDeadline = Date.now() + 60000;
    while ((await client.ledger()).leases.length && Date.now() < cleanupDeadline)
      await setTimeout(250);
    assert.deepEqual((await client.ledger()).leases, [], "Task-created leases must be released");
  } finally {
    await browser?.close();
    await daemon.stop();
  }
}
