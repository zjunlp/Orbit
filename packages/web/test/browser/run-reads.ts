// Real Chromium with explicit API/SSE fixtures; no experiment execution or real cancellation.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BenchJobDetail, type Run, RunUsage } from "@zjunlp/orbit/contracts";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";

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
const send = (page: Page, type: string, data: unknown) =>
  page.evaluate(
    (value) => window.dispatchEvent(new CustomEvent("fixture-stream", { detail: value })),
    { type, data: JSON.stringify(data) },
  );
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
  await context.addInitScript(() => {
    class FixtureSource extends EventTarget {
      readyState = 1;
      static CLOSED = 2;
      constructor() {
        super();
        window.addEventListener("fixture-stream", (event) => {
          const { type, data } = (event as CustomEvent).detail;
          this.dispatchEvent(new MessageEvent(type, { data }));
        });
        setTimeout(() => this.dispatchEvent(new Event("open")), 0);
      }
      close() {
        this.readyState = 2;
      }
    }
    Object.defineProperty(window, "EventSource", { value: FixtureSource });
  });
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
    return { observed: observed.promise, release };
  };
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => void dialog.accept());
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const match = path.match(/^\/api\/v1\/runs\/([^/]+)(?:\/(cancel))?$/);
    if (match) {
      const id = decodeURIComponent(match[1] as string);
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
    if (path === "/api/v1/runs") return route.fulfill({ json: { runs: list, next: null } });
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
    const run = conversationRun("detail-deleted");
    records.set(run.id, run);
    const pending = hold(`/api/v1/runs/${run.id}`);
    await page.goto(`${origin}/runs/${run.id}`);
    await pending.observed;
    records.delete(run.id);
    await send(page, "deleted", { ids: [run.id] });
    pending.release();
    await page.getByRole("heading", { name: "Run not found", exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Run notes" }).count(), 0);
    records.set(run.id, run);
    await page.getByRole("button", { name: "Retry run", exact: true }).click();
    await page.getByRole("region", { name: "Run notes" }).waitFor();
    records.delete(run.id);
    await send(page, "deleted", { ids: [run.id] });
    await page.getByRole("heading", { name: "Run not found", exact: true }).waitFor();
    assert.equal(await page.getByRole("region", { name: "Run notes" }).count(), 0);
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

  await writeFile(join(output, "checks.json"), JSON.stringify({ checks }, null, 2));
  console.log(JSON.stringify({ output, checks }));
} finally {
  console.log(`Run read browser artifacts: ${output}`);
  await browser.close();
  await server.close();
}
