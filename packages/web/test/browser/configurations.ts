// Explicit saved-configuration replies; no Agent runs, authentication checks or benchmark writes.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MethodList, MetricSpec } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-configurations-browser-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const benchmark = "benchmark-with-a-long-name-for-responsive-evaluation-review";
const beta = "beta-configuration-with-a-long-name-for-mobile-review";
const metrics = [
  MetricSpec.parse({
    name: "score",
    label: "Score",
    unit: "%",
    higherIsBetter: true,
    primary: true,
    range: [0, 100],
  }),
  MetricSpec.parse({ name: "latency", label: "Latency", unit: "s", higherIsBetter: false }),
];
const at = "2026-12-02T00:00:00Z";
function data(metricName: string) {
  const metric = metrics.find((m) => m.name === metricName) ?? metrics[0];
  return MethodList.parse({
    methods: ["alpha", beta].map((name, i) => ({
      name,
      agents: ["external"],
      revisions: [
        {
          revision: i ? "bbbbbbbbbbbb" : "aaaaaaaaaaaa",
          basis: {
            agent: "external",
            model: null,
            effort: null,
            authKind: null,
            cliVersion: null,
            bundleDigest: null,
            entrypoint: "/fixture/adapter",
            config: null,
          },
          approximate: false,
          lineage: null,
          firstAt: at,
          results: [
            { benchmark, condition: "condition-a", taskSet: "tasks-a" },
            { benchmark, condition: "condition-b", taskSet: "tasks-a" },
            { benchmark, condition: "condition-b", taskSet: "tasks-b" },
            { benchmark: "second-benchmark", condition: "condition-c", taskSet: "tasks-c" },
          ].map((scope, j) => ({
            ...scope,
            job: `${name}-${j}`,
            method: name,
            at: `2026-12-02T00:00:0${j}Z`,
            tasks: 1,
            metrics,
            metric,
            reportRevision: null,
            versus: null,
            summary: {
              method: name,
              trials: 1,
              valid: 1,
              invalid: 0,
              unknown: 0,
              pending: 0,
              metrics: {
                score: { mean: 50 + i, se: null, ci: null, tasks: 1, trials: 1 },
                latency: { mean: 3 + i, se: null, ci: null, tasks: 1, trials: 1 },
              },
            },
          })),
        },
      ],
    })),
  });
}
let fail = true,
  holdScore = false,
  omitAlpha = false,
  empty = false;
let initialTag = 'W/"initial-methods"';
const held = Promise.withResolvers<void>(),
  release = Promise.withResolvers<void>();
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
    return route.fulfill({ status: 405, json: { error: "No fixture mutations" } });
  }
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/methods") {
    const metric = url.searchParams.get("metric") ?? "score";
    if (holdScore && metric === "score") {
      held.resolve();
      await release.promise;
    }
    if (fail)
      return route.fulfill({ status: 503, json: { error: "Explicit configuration read failure" } });
    const headers = initialTag ? { ETag: initialTag } : undefined;
    if (initialTag && route.request().headers()["if-none-match"] === initialTag)
      return route.fulfill({ status: 304, headers });
    const body = data(metric);
    if (empty) body.methods = [];
    else if (omitAlpha) body.methods = body.methods.filter((line) => line.name !== "alpha");
    return route.fulfill({ json: body, headers });
  }
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
const scope = new URLSearchParams({ m: "alpha", b: benchmark, c: "condition-a", tasks: "tasks-a" });
try {
  await page.goto(`${base}/configurations?${scope}`);
  await page.getByRole("button", { name: "Retry configurations", exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("heading", { name: "No evaluation configurations yet", exact: true })
      .count(),
    0,
  );
  fail = false;
  await page.getByRole("button", { name: "Retry configurations", exact: true }).click();
  await page.getByRole("img", { name: "Score by evaluation", exact: true }).waitFor();
  const status = page.getByRole("region", { name: "configurations read status", exact: true });
  const first = await status.locator("time").getAttribute("datetime");
  const unchanged = page.waitForResponse("**/api/v1/methods");
  await status.getByRole("button", { name: "Refresh configurations" }).click();
  assert.equal((await unchanged).status(), 304);
  initialTag = "";
  await page.waitForFunction(
    (time) =>
      document
        .querySelector('[aria-label="configurations read status"] time')
        ?.getAttribute("datetime") !== time,
    first,
  );
  assert(await page.getByRole("img", { name: "Score by evaluation" }).isVisible());
  checks.push("An unchanged method read renews the receipt and retains the selected chart");
  const receipt = await status.locator("time").getAttribute("datetime");
  fail = true;
  await page.getByRole("button", { name: "Refresh configurations", exact: true }).click();
  await status.getByRole("alert").waitFor();
  assert.equal(await status.locator("time").getAttribute("datetime"), receipt);
  assert(await page.getByRole("img", { name: "Score by evaluation", exact: true }).isVisible());
  await page.getByRole("searchbox", { name: "Search configurations", exact: true }).fill("beta");
  await page
    .getByText("Selected configuration is hidden by the search.", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("m"), "alpha");
  await page.getByRole("button", { name: "Clear configuration search", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("q"), null);
  checks.push(
    "Initial and later failures retry with dated results; search preserves the selected configuration and explains hidden selections",
  );

  await page.getByRole("combobox", { name: "Metric", exact: true }).selectOption("latency");
  await status.getByRole("alert").waitFor();
  assert.equal(
    await page.getByRole("img", { name: "Score by evaluation", exact: true }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("img", { name: "Latency by evaluation", exact: true }).count(),
    0,
  );
  fail = false;
  await page.getByRole("button", { name: "Retry configurations", exact: true }).click();
  await page.getByRole("img", { name: "Latency by evaluation", exact: true }).waitFor();
  holdScore = true;
  await page.getByRole("combobox", { name: "Metric", exact: true }).selectOption("score");
  await held.promise;
  await page.evaluate((query) => {
    history.pushState(null, "", `/configurations?${query}&metric=latency`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, scope.toString());
  await page.getByRole("img", { name: "Latency by evaluation", exact: true }).waitFor();
  holdScore = false;
  release.resolve();
  await setTimeout(100);
  assert.equal(
    await page.getByRole("img", { name: "Score by evaluation", exact: true }).count(),
    0,
  );
  checks.push(
    "Failed metric changes hide previous metric results and a late obsolete reply cannot replace the newly selected metric",
  );

  for (const [key, kind] of [
    ["m", "configuration"],
    ["b", "benchmark"],
    ["c", "evaluation conditions"],
    ["tasks", "task set"],
    ["metric", "metric"],
  ]) {
    assert(key && kind);
    const query = new URLSearchParams(scope);
    query.set(key, "missing-selection");
    await page.goto(`${base}/configurations?${query}`);
    await page
      .getByRole("heading", {
        name: `Selected ${kind} ${kind === "evaluation conditions" ? "are" : "is"} unavailable`,
        exact: true,
      })
      .waitFor();
    assert.equal(await page.locator("svg.trend").count(), 0);
    assert.equal(new URL(page.url()).searchParams.get(key), "missing-selection");
    await page.getByRole("button", { name: `Use available ${kind}`, exact: true }).click();
    await page.getByRole("img", { name: "Score by evaluation", exact: true }).waitFor();
    assert.equal(new URL(page.url()).searchParams.get(key), null);
  }
  checks.push(
    "Missing configuration, benchmark, conditions, task set and metric retain the saved link until an explicit recovery action",
  );

  omitAlpha = true;
  await page.getByRole("button", { name: "Refresh configurations", exact: true }).click();
  await page
    .getByRole("heading", { name: "Selected configuration is unavailable", exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("m"), "alpha");
  assert.equal(await page.locator("svg.trend").count(), 0);
  omitAlpha = false;
  await page.getByRole("button", { name: "Refresh configurations", exact: true }).click();
  await page.getByRole("img", { name: "Score by evaluation", exact: true }).waitFor();
  checks.push(
    "A configuration disappearing from a successful refresh is not silently replaced and can recover under its original selection",
  );

  const mobile = new URLSearchParams({
    m: beta,
    b: benchmark,
    c: "condition-b",
    tasks: "tasks-b",
    metric: "latency",
  });
  await page.goto(`${base}/configurations?${mobile}`);
  await page.getByRole("img", { name: "Latency by evaluation", exact: true }).waitFor();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `mobile-${theme}.png`), fullPage: true });
    await page.getByRole("region", { name: "Configuration version results", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.reload();
  await page.getByRole("img", { name: "Latency by evaluation", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.toString(), mobile.toString());
  checks.push(
    "Long configuration and benchmark names, filters and version tables fit 320px light/dark views; keyboard scrolling and saved selection reload work",
  );
  empty = true;
  await page.goto(`${base}/configurations`);
  await page
    .getByRole("heading", { name: "No evaluation configurations yet", exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Refresh configurations", exact: true }).waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), checks, errors, unexpected }, null, 2),
  );
  console.error(`Configuration browser failed: ${output}`);
  throw error;
} finally {
  release.resolve();
  await browser.close();
  await server.close();
}
