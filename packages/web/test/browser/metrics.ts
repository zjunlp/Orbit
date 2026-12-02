// Real Chromium with explicit API/SSE/metric fixtures; no experiment execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Metrics, Run } from "@zjunlp/orbit/contracts";
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-metrics-browser-"));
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
    failures: Map<string, number>;
    reads: Map<string, number>;
    metricValues: Map<string, number | null>;
    metricDetails: Map<string, Partial<Metrics>>;
    metricFailures: Set<string>;
    metricReads: Map<string, number>;
    hold: (path: string) => { observed: Promise<void>; release: () => void };
  }) => Promise<void>,
) {
  if (process.env.ORBIT_METRICS_CASE && process.env.ORBIT_METRICS_CASE !== name) return;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => {
    const holder = window as unknown as { metricAborts: string[] };
    holder.metricAborts = [];
    const original = window.fetch;
    window.fetch = (input, init) => {
      const url = String(input);
      if (url.endsWith("/metrics"))
        init?.signal?.addEventListener("abort", () => holder.metricAborts.push(url), {
          once: true,
        });
      const ignore = new URLSearchParams(location.search).has("ignoreAbort");
      return original(input, ignore ? { ...init, signal: undefined } : init);
    };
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
  const failures = new Map<string, number>();
  const reads = new Map<string, number>();
  const metricValues = new Map<string, number | null>();
  const metricDetails = new Map<string, Partial<Metrics>>();
  const metricFailures = new Set<string>();
  const metricReads = new Map<string, number>();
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
  page.on("console", (message) => {
    if (message.type() === "error" && message.text().includes("same key"))
      errors.push(message.text());
  });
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
    if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
    if (path === "/api/v1/runs") return route.fulfill({ json: { runs: list, next: null } });
    if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
    if (path.endsWith("/artifacts"))
      return route.fulfill({ json: { files: [], truncated: false } });
    if (path.endsWith("/metrics")) {
      const id = decodeURIComponent(path.split("/")[4] as string);
      metricReads.set(id, (metricReads.get(id) ?? 0) + 1);
      const value = metricValues.get(id) ?? null;
      const status = metricFailures.has(id) ? 503 : 200;
      const json =
        status === 503
          ? { error: "Synthetic metrics unavailable" }
          : {
              series:
                value === null
                  ? []
                  : [
                      {
                        key: "train/loss",
                        points: [
                          [1, value * 2],
                          [2, value],
                        ],
                      },
                    ],
              summary: value === null ? {} : { "train/loss": value },
              invalidLines: 0,
              ...metricDetails.get(id),
            };
      const gate = gates.get(path);
      if (gate) {
        gate.entered();
        await gate.promise;
      }
      return route.fulfill({ status, json });
    }
    if (path.endsWith("/logs"))
      return route.fulfill({ json: { text: "", offset: 0, next: 0, size: 0, eof: true } });
    unexpected.push(`${req.method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
  });
  try {
    await execute({
      page,
      list,
      records,
      failures,
      reads,
      metricValues,
      metricDetails,
      metricFailures,
      metricReads,
      hold,
    });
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
  await check("invalid-file-diagnostics", async ({ page, list, metricValues, metricDetails }) => {
    const run = conversationRun("metric-invalid-file");
    list.push(run);
    metricDetails.set(run.id, {
      invalidLines: 3,
      oversizedLines: 1,
      omittedValues: 2,
      invalidSamples: [
        { line: 1, reason: "json" },
        { line: 2, reason: "step" },
        { line: 3, reason: "size" },
      ],
    });
    await page.goto(`${origin}/runs/${run.id}`);
    const diagnostic = page.getByRole("region", { name: "Metric file diagnostics", exact: true });
    await diagnostic.getByText("Line 1: invalid JSON", { exact: true }).waitFor();
    await page.getByText(/No usable metric values in this read/).waitFor();
    assert.equal(await page.getByText(/No metrics\. Append/).count(), 0);
    await page.getByRole("link", { name: /^Metrics/ }).click();
    await page
      .getByRole("heading", { name: "No usable metric values in this read", exact: true })
      .waitFor();
    for (const width of [320, 390, 1024]) {
      for (const theme of ["light", "dark"]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        await diagnostic.scrollIntoViewIfNeeded();
        assert(await diagnostic.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        const box = await diagnostic.boundingBox();
        assert(box && box.x >= 0 && box.x + box.width <= width + 1);
        await diagnostic.screenshot({
          path: join(output, `metric-diagnostics-${width}-${theme}.png`),
        });
      }
    }
    metricDetails.delete(run.id);
    metricValues.set(run.id, 0.25);
    await page.getByRole("button", { name: "Refresh metrics", exact: true }).click();
    await page.getByRole("cell", { name: "0.25", exact: true }).first().waitFor();
    assert.equal(await diagnostic.count(), 0);
  });
  await check("pending-file-tail", async ({ page, list, metricValues, metricDetails }) => {
    const run = running("metric-pending-line");
    list.push(run);
    metricDetails.set(run.id, { pendingLine: true });
    await page.goto(`${origin}/runs/${run.id}?tab=metrics`);
    await page
      .getByRole("heading", { name: "Waiting for a complete metrics line", exact: true })
      .waitFor();
    await page.getByText(/Waiting for the last metrics line to finish/).waitFor();
    assert.equal(await page.getByText("No metrics yet", { exact: true }).count(), 0);
    metricDetails.delete(run.id);
    metricValues.set(run.id, 0.125);
    await page.getByRole("button", { name: "Refresh metrics", exact: true }).click();
    await page.getByRole("cell", { name: "0.125", exact: true }).first().waitFor();
    assert.equal(
      await page.getByRole("region", { name: "Metric file diagnostics", exact: true }).count(),
      0,
    );
  });
  await check("sampled-full-statistics", async ({ page, list, metricDetails }) => {
    const run = conversationRun("metric-sampled");
    list.push(run);
    const key = `train/${"a-long-metric-name-".repeat(8)}`;
    metricDetails.set(run.id, {
      series: [
        {
          key,
          points: [
            [1, 1],
            [12000, 0.25],
          ],
          totalPoints: 12000,
          min: -9876,
          max: 9876,
        },
      ],
      summary: { [key]: 0.25 },
    });
    await page.goto(`${origin}/runs/${run.id}?tab=metrics`);
    await page.getByText(/Curves sampled for display/).waitFor();
    const table = page.getByRole("region", { name: "Metric statistics", exact: true });
    await table.getByRole("cell", { name: "-9,876", exact: true }).waitFor();
    await table.getByRole("cell", { name: "9,876", exact: true }).waitFor();
    await table.getByText("2 plotted", { exact: true }).waitFor();
    assert(await table.getByRole("cell", { name: /12000.*2 plotted/ }).isVisible());
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const chart = page.locator(".chart-card").first();
      await chart.scrollIntoViewIfNeeded();
      const chartBox = await chart.boundingBox();
      assert(
        chartBox && chartBox.x >= 0 && chartBox.x + chartBox.width <= width + 1,
        "Metric charts must stay inside the mobile viewport",
      );
      assert(
        await chart.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        "Long metric names must wrap within their cards",
      );
      await chart.screenshot({ path: join(output, `sampled-chart-${width}.png`) });
      await table.scrollIntoViewIfNeeded();
      const box = await table.boundingBox();
      assert(
        box && box.x >= 0 && box.x + box.width <= width + 1,
        "Statistics must stay inside the mobile viewport",
      );
      await table.focus();
      await table.press("ArrowRight");
      await page.waitForTimeout(150);
      assert(
        await table.evaluate((el) => el.scrollLeft > 0),
        "Statistics must scroll with the keyboard",
      );
      await page.screenshot({
        path: join(output, `sampled-statistics-${width}.png`),
        fullPage: true,
      });
    }
  });
  await check(
    "comparison-file-diagnostics",
    async ({ page, list, metricValues, metricDetails }) => {
      const first = conversationRun("metric-invalid-comparison");
      const second = conversationRun("metric-pending-comparison");
      list.push(first, second);
      metricDetails.set(first.id, {
        invalidLines: 1,
        invalidSamples: [{ line: 5, reason: "object" }],
      });
      metricDetails.set(second.id, { pendingLine: true });
      await page.goto(`${origin}/compare?ids=${first.id},${second.id}`);
      const status = page.getByRole("region", { name: "Comparison metrics", exact: true });
      const diagnostic = status.getByRole("region", {
        name: "Metric file diagnostics",
        exact: true,
      });
      await diagnostic
        .filter({ hasText: first.id })
        .getByText("Line 5: expected a JSON object", { exact: true })
        .waitFor();
      await diagnostic
        .filter({ hasText: second.id })
        .getByText(/Waiting for the last metrics line/)
        .waitFor();
      await page
        .getByRole("heading", { name: "No usable metric values in these reads", exact: true })
        .waitFor();
      assert.equal(
        await page
          .getByRole("heading", { name: "These runs recorded no metrics", exact: true })
          .count(),
        0,
      );
      metricDetails.delete(first.id);
      metricDetails.delete(second.id);
      metricValues.set(first.id, 0.5);
      metricValues.set(second.id, 0.25);
      await status.getByRole("button", { name: "Refresh metrics", exact: true }).click();
      await page.getByRole("cell", { name: "0.25", exact: false }).first().waitFor();
      assert.equal(await diagnostic.count(), 0);
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 900 });
        const chart = page.locator(".chart-card").first();
        await chart.scrollIntoViewIfNeeded();
        const box = await chart.boundingBox();
        assert(
          box && box.x >= 0 && box.x + box.width <= width + 1,
          "Comparison charts must fit the mobile viewport",
        );
        assert(await chart.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        await chart.screenshot({ path: join(output, `comparison-chart-${width}.png`) });
      }
    },
  );
  await check("compare-stale", async ({ page, list, metricValues, metricFailures }) => {
    const first = running("metric-first");
    const second = running("metric-second");
    list.push(first, second);
    metricValues.set(first.id, 0.5);
    metricValues.set(second.id, 0.25);
    await page.goto(`${origin}/compare?ids=${first.id},${second.id}`);
    const row = page
      .getByRole("row")
      .filter({ has: page.locator(`a[href="/runs/${second.id}"]`) })
      .first();
    await row.getByRole("cell", { name: "0.25", exact: false }).waitFor();
    metricFailures.add(second.id);
    const response = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === `/api/v1/runs/${second.id}/metrics` && r.status() === 503,
    );
    await send(page, "run", conversationRun(first.id));
    await response;
    await flush(page);
    assert(
      await row.getByRole("cell", { name: "0.25", exact: false }).isVisible(),
      "A failed refresh must retain the prior comparison value",
    );
    const status = page.getByRole("region", { name: "Comparison metrics", exact: true });
    await status.getByText("Synthetic metrics unavailable", { exact: false }).waitFor();
    await row.getByText("Metrics read failed", { exact: true }).waitFor();
    await status.getByText(/Last successful read/).waitFor();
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
        await status.screenshot({ path: join(output, `compare-metrics-${width}-${theme}.png`) });
      }
    }
    metricFailures.delete(second.id);
    metricValues.set(second.id, 0.125);
    await status.getByRole("button", { name: "Retry metrics", exact: true }).click();
    await row.getByRole("cell", { name: "0.125", exact: false }).waitFor();
    assert.equal(
      await status.getByText("Synthetic metrics unavailable", { exact: false }).count(),
      0,
    );
    await page.getByPlaceholder("Filter metrics (regex)…").fill("not-present");
    await page
      .getByRole("heading", { name: "No metrics match this filter", exact: true })
      .waitFor();
    assert.equal(
      await page.getByText("These runs recorded no metrics", { exact: true }).count(),
      0,
    );
  });
  await check("detail-retry", async ({ page, list, metricValues, metricFailures, hold }) => {
    const run = conversationRun("metric-detail");
    list.push(run);
    metricFailures.add(run.id);
    await page.goto(`${origin}/runs/${run.id}`);
    const status = page.getByRole("region", { name: "Metrics read status", exact: true });
    await status.getByText("Synthetic metrics unavailable", { exact: true }).waitFor();
    assert.equal(await page.getByText(/No metrics\. Append/).count(), 0);
    metricFailures.delete(run.id);
    metricValues.set(run.id, 0.5);
    const pending = hold(`/api/v1/runs/${run.id}/metrics`);
    await status.getByRole("button", { name: "Retry metrics", exact: true }).click();
    await pending.observed;
    assert(
      await status.getByRole("button", { name: "Refreshing metrics…", exact: true }).isDisabled(),
    );
    pending.release();
    await page.getByRole("cell", { name: "0.5", exact: true }).waitFor();
    metricFailures.add(run.id);
    await status.getByRole("button", { name: "Refresh metrics", exact: true }).click();
    await status.getByText("Synthetic metrics unavailable", { exact: true }).waitFor();
    await status.getByText(/Showing the last successful read/).waitFor();
    assert(await page.getByRole("cell", { name: "0.5", exact: true }).isVisible());
    const summary = page.getByRole("region", { name: "Run metrics summary", exact: true });
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await summary.scrollIntoViewIfNeeded();
      assert(
        await summary.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        "Overview metrics must stay within the mobile card",
      );
      if (width === 320) {
        const values = summary.getByRole("region", { name: "Metric values", exact: true });
        await values.focus();
        await values.press("ArrowRight");
        await page.waitForTimeout(150);
        assert(
          await values.evaluate((el) => el.scrollLeft > 0),
          "Metric values must scroll with the keyboard",
        );
      }
      await summary.screenshot({ path: join(output, `overview-metrics-${width}.png`) });
    }
    await page.getByRole("link", { name: /^Metrics/ }).click();
    await page.getByRole("cell", { name: "0.5", exact: true }).first().waitFor();
    await page.getByPlaceholder("Filter metrics (regex)…").fill("train");
    await page.getByRole("button", { name: "log y", exact: true }).click();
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
        await status.screenshot({ path: join(output, `metrics-${width}-${theme}.png`) });
      }
    }
    metricFailures.delete(run.id);
    metricValues.set(run.id, 0.125);
    await status.getByRole("button", { name: "Retry metrics", exact: true }).click();
    await page.getByRole("cell", { name: "0.125", exact: true }).first().waitFor();
    assert.equal(await page.getByPlaceholder("Filter metrics (regex)…").inputValue(), "train");
    assert.match(
      (await page.getByRole("button", { name: "log y", exact: true }).getAttribute("class")) ?? "",
      /\bon\b/,
    );
    await page.getByPlaceholder("Filter metrics (regex)…").fill("not-present");
    await page
      .getByRole("heading", { name: "No metrics match this filter", exact: true })
      .waitFor();
  });
  await check("compare-remote-records", async ({ page, list, metricValues, metricReads }) => {
    const run = conversationRun("metric-remote");
    Object.assign(run, { remote: true, recordSync: "pending" });
    list.push(run);
    metricValues.set(run.id, 0.5);
    await page.goto(`${origin}/compare?ids=${run.id}`);
    await page.getByRole("cell", { name: "0.5", exact: true }).waitFor();
    metricValues.set(run.id, 0.25);
    await page.getByRole("cell", { name: "0.25", exact: true }).waitFor();
    metricValues.set(run.id, 0.125);
    run.recordSync = "complete";
    await send(page, "run", run);
    await page.getByRole("cell", { name: "0.125", exact: true }).waitFor();
    const count = metricReads.get(run.id);
    await page.waitForTimeout(5300);
    assert.equal(metricReads.get(run.id), count, "Completed record collection must stop polling");
  });
  await check("compare-empty-and-failure", async ({ page, list, metricValues, metricFailures }) => {
    const first = conversationRun("metric-empty");
    const second = conversationRun("metric-failed");
    list.push(first, second);
    metricValues.set(first.id, null);
    metricFailures.add(second.id);
    await page.goto(`${origin}/compare?ids=${first.id},${second.id}`);
    const status = page.getByRole("region", { name: "Comparison metrics", exact: true });
    await status.getByText("Synthetic metrics unavailable", { exact: false }).waitFor();
    assert.equal(
      await page.getByText("These runs recorded no metrics", { exact: true }).count(),
      0,
    );
    metricFailures.delete(second.id);
    metricValues.set(second.id, null);
    await status.getByRole("button", { name: "Retry metrics", exact: true }).click();
    await page
      .getByRole("heading", { name: "These runs recorded no metrics", exact: true })
      .waitFor();
  });
  for (const ignored of [false, true]) {
    for (const view of ["detail", "compare"]) {
      await check(
        `${view}-metrics-navigation${ignored ? "-ignored-abort" : ""}`,
        async ({ page, list, metricValues, hold }) => {
          const first = conversationRun("metric-nav-old");
          const second = conversationRun("metric-nav-new");
          list.push(first, second);
          metricValues.set(first.id, 0.5);
          metricValues.set(second.id, 0.125);
          const pending = hold(`/api/v1/runs/${first.id}/metrics`);
          const path = (id: string) =>
            (view === "detail" ? `/runs/${id}?tab=metrics` : `/compare?ids=${id}`) +
            (ignored ? "&ignoreAbort=1" : "");
          await page.goto(`${origin}${path(first.id)}`);
          await pending.observed;
          await page.evaluate((value) => {
            history.pushState(null, "", value);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }, path(second.id));
          await page.getByRole("cell", { name: "0.125", exact: true }).first().waitFor();
          pending.release();
          await flush(page);
          assert.equal(await page.getByRole("cell", { name: "0.5", exact: true }).count(), 0);
          assert(
            (
              await page.evaluate(
                () => (window as unknown as { metricAborts: string[] }).metricAborts,
              )
            ).some((url) => url.includes(first.id)),
          );
        },
      );
    }
  }
  for (const view of ["detail", "compare"]) {
    await check(`${view}-reconnect`, async ({ page, list, metricValues, metricFailures }) => {
      const run = conversationRun("metric-reconnect");
      list.push(run);
      metricValues.set(run.id, 0.5);
      await page.goto(
        `${origin}${view === "detail" ? `/runs/${run.id}?tab=metrics` : `/compare?ids=${run.id}`}`,
      );
      await page.getByRole("cell", { name: "0.5", exact: true }).first().waitFor();
      metricFailures.add(run.id);
      await send(page, "error", {});
      const status = page.getByRole("region", {
        name: view === "detail" ? "Metrics read status" : "Comparison metrics",
        exact: true,
      });
      await status.getByText("Synthetic metrics unavailable", { exact: false }).waitFor();
      metricFailures.delete(run.id);
      metricValues.set(run.id, 0.125);
      await send(page, "open", {});
      await page.getByRole("cell", { name: "0.125", exact: true }).first().waitFor();
      assert.equal(
        await status.getByText("Synthetic metrics unavailable", { exact: false }).count(),
        0,
      );
    });
  }
  await check("compare-hidden-polling", async ({ page, list, metricValues, metricReads }) => {
    const run = running("metric-visibility");
    list.push(run);
    metricValues.set(run.id, 0.5);
    await page.goto(`${origin}/compare?ids=${run.id}`);
    await page.getByRole("cell", { name: "0.5", exact: true }).waitFor();
    const visibility = (value: string) =>
      page.evaluate((state) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
        document.dispatchEvent(new Event("visibilitychange"));
      }, value);
    await visibility("hidden");
    const count = metricReads.get(run.id);
    metricValues.set(run.id, 0.25);
    await page.waitForTimeout(5300);
    assert.equal(metricReads.get(run.id), count);
    await visibility("visible");
    await page.getByRole("cell", { name: "0.25", exact: true }).waitFor();
    assert.equal(metricReads.get(run.id), (count ?? 0) + 1);
  });
  await check(
    "compare-bounded-and-aborted-queue",
    async ({ page, list, metricValues, metricReads, hold }) => {
      const ids = Array.from({ length: 12 }, (_, index) => `metric-queue-${index}`);
      const pending = ids.map((id) => {
        list.push(conversationRun(id));
        metricValues.set(id, 0.5);
        return hold(`/api/v1/runs/${id}/metrics`);
      });
      await page.goto(`${origin}/compare?ids=${ids.join(",")}`);
      await Promise.all(pending.slice(0, 6).map((read) => read.observed));
      assert.equal(metricReads.size, 6);
      pending[0]?.release();
      await pending[6]?.observed;
      assert.equal(metricReads.size, 7);
      await page.evaluate(() => {
        history.pushState(null, "", "/compare");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      for (const read of pending) read.release();
      await flush(page);
      assert.equal(metricReads.size, 7, "Leaving the selection must stop queued reads");
    },
  );
  await writeFile(join(output, "checks.json"), JSON.stringify({ checks }, null, 2));
  console.log(JSON.stringify({ output, checks }));
} finally {
  console.log(`Metrics browser artifacts: ${output}`);
  await browser.close();
  await server.close();
}
