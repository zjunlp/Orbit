// Chromium with explicit catalog replies; no adapter checks, registrations or experiments.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BenchCatalog } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-catalog-recovery-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const catalog = BenchCatalog.parse({
  entries: [
    {
      benchmark: {
        name: "fixture-setup",
        adapter: "harbor",
        path: "/fixture",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
      },
      identity: { id: "fixture", name: "Fixture benchmark" },
      identitySource: "label",
      listing: {
        at: "2026-12-01T00:00:00Z",
        capabilities: null,
        metrics: [],
        official: null,
        oracleTasks: null,
        coverage: {
          total: 2,
          supported: 2,
          suites: [{ suite: "fixture", total: 2, supported: 2 }],
          reasons: [],
        },
      },
      capabilities: null,
      listingError: "Explicit retained task-list error",
      refreshing: false,
      calibrations: [],
      jobs: 0,
      methods: [],
    },
  ],
  supported: [
    {
      id: "fixture",
      name: "Fixture benchmark",
      description: "Explicit catalog fixture.",
      taxonomyGroups: [{ label: "Test protocol", taxonomy: { domains: ["science"] } }],
      suites: ["fixture"],
      integrations: [
        { name: "Fixture route", url: "https://example.invalid/guide", scope: "Synthetic only" },
      ],
      verification: {
        detail: "No real benchmark validation",
        url: "https://example.invalid/evidence",
      },
      registrationNames: ["fixture-setup"],
    },
  ],
});
const fixture = catalog.entries[0];
assert(fixture?.listing);
const savedListing = fixture.listing;
let failRead = true,
  failCheck = false,
  holdCheck = false,
  rechecks = 0,
  reads = 0;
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
page.on("pageerror", (e) => errors.push(e.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url()),
    path = url.pathname;
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path.endsWith("/stream"))
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/bench/catalog" && route.request().method() === "GET") {
    if (url.searchParams.has("refresh")) {
      assert.equal(url.searchParams.get("refresh"), "fixture-setup");
      rechecks++;
      if (holdCheck) {
        held.resolve();
        await release.promise;
      }
      return failCheck
        ? route.fulfill({ status: 503, json: { error: "Explicit task-check request failed" } })
        : route.fulfill({ json: catalog });
    }
    reads++;
    return failRead
      ? route.fulfill({ status: 503, json: { error: "Explicit catalog read failed" } })
      : route.fulfill({ json: catalog });
  }
  unexpected.push(`${route.request().method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
try {
  await page.goto(`${base}/benchmarks?q=fixture&compare=fixture`);
  await page.getByRole("alert").filter({ hasText: "Explicit catalog read failed" }).waitFor();
  failRead = false;
  await page.getByRole("button", { name: "Retry library", exact: true }).click();
  await page.getByRole("heading", { name: "Fixture benchmark", exact: true }).waitFor();
  const firstReceipt = await page.locator(".catalog-read-status time").getAttribute("datetime");
  failRead = true;
  await page.getByRole("button", { name: "Refresh library", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Showing the last loaded library" }).waitFor();
  assert.equal(
    await page.locator(".catalog-read-status time").getAttribute("datetime"),
    firstReceipt,
  );
  assert.equal(
    await page.getByRole("searchbox", { name: "Search benchmarks" }).inputValue(),
    "fixture",
  );
  assert.equal(new URL(page.url()).searchParams.get("compare"), "fixture");
  assert.equal(rechecks, 0);
  checks.push(
    "Library initial/refresh failures retry without losing cards, query, comparison selection or the last successful receipt time",
  );
  failRead = false;
  await page.getByRole("button", { name: "Retry library", exact: true }).click();
  await page.getByRole("button", { name: "Refresh library", exact: true }).waitFor();
  await page.getByRole("link", { name: "Local setups", exact: true }).click();
  const notice = page.locator(".catalog-listing-status");
  await notice.getByText("Task refresh failed.", { exact: true }).waitFor();
  assert.match(await notice.innerText(), /Showing saved tasks/);
  assert.equal(await notice.locator("time").getAttribute("datetime"), "2026-12-01T00:00:00Z");
  assert.equal(await page.locator(".benchmark-task-count b").innerText(), "2");
  await page.getByRole("searchbox", { name: "Search benchmarks" }).fill("fixture");
  failRead = true;
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Showing the last loaded local setups" })
    .waitFor();
  assert(await page.getByRole("button", { name: "Recheck task lists", exact: true }).isDisabled());
  assert.equal(rechecks, 0);
  failRead = false;
  await page.getByRole("button", { name: "Retry local setups", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(
    await page.getByRole("searchbox", { name: "Search benchmarks" }).inputValue(),
    "fixture",
  );
  checks.push(
    "Local reads recover separately from task rechecks, retain saved coverage and show its actual successful timestamp beside adapter failures",
  );
  failCheck = true;
  await page.getByRole("button", { name: "Recheck task lists", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Could not request task-list checks" }).waitFor();
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await page.waitForFunction(
    () =>
      !Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("Refresh local setups"),
      )?.disabled,
  );
  assert(
    await page
      .getByRole("alert")
      .filter({ hasText: "Could not request task-list checks" })
      .isVisible(),
  );
  assert.equal(rechecks, 1);
  failCheck = false;
  fixture.refreshing = true;
  await page.getByRole("button", { name: "Retry task checks", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "1 task list(s) updating" }).waitFor();
  assert(await page.getByRole("button", { name: "Recheck task lists", exact: true }).isDisabled());
  fixture.refreshing = false;
  fixture.listingError = null;
  savedListing.at = "2026-12-02T00:00:00Z";
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await notice.waitFor({ state: "detached" });
  assert.equal(rechecks, 2);
  checks.push(
    "Failed check requests remain distinct from successful catalog reads; explicit retry requests adapter checks and running checks suppress duplicate requests",
  );
  fixture.listingError =
    "Explicit retained task-list error with a long setup path /data/benchmark-fixture/resources/native-environment";
  await page.getByRole("button", { name: "Refresh local setups", exact: true }).click();
  await notice.waitFor();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.locator(".catalog-task-checks").scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `controls-${theme}.png`) });
    await notice.scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".benchmark-library")
        .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `retained-${theme}.png`) });
  }
  checks.push("Read/check controls and retained-list failure details fit 320px in both themes");
  await page.setViewportSize({ width: 1280, height: 960 });
  holdCheck = true;
  await page.getByRole("button", { name: "Recheck task lists", exact: true }).click();
  await held.promise;
  assert(await page.getByRole("button", { name: "Requesting checks…", exact: true }).isDisabled());
  await page.getByRole("link", { name: "All benchmarks", exact: true }).click();
  release.resolve();
  await page.getByRole("heading", { name: "Benchmarks.", exact: true }).waitFor();
  assert.equal(await page.locator(".catalog-task-checks").count(), 0);
  assert.equal(rechecks, 3);
  assert(reads > rechecks);
  checks.push(
    "Leaving local setups while requesting checks cannot attach a late reply to the library",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ result: "passed", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} finally {
  release.resolve();
  await browser.close();
  await server.close();
}
