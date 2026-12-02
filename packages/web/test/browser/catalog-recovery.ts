// Chromium with explicit catalog replies; no adapter checks, registrations or experiments.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchCatalog,
  BenchJob,
  CalibrationRequest,
  type CalibrationRequestInput,
} from "@zjunlp/orbit/contracts";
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
const calibrationRequests: CalibrationRequestInput[] = [];
const accepted = new Map<string, BenchJob>();
let submitMode: "fail" | "accept" | "lost" | "held" | "conflict" | "wrong" = "fail";
const calibrationHeld = Promise.withResolvers<void>();
const calibrationRelease = Promise.withResolvers<void>();
let jobSequence = 0;
const calibrationJob = (input: CalibrationRequestInput) => {
  const body = CalibrationRequest.parse(input);
  assert(!("policyRef" in body));
  assert(body.requestId);
  const existing = accepted.get(body.requestId);
  if (existing) return existing;
  const job = BenchJob.parse({
    id: `accepted-calibration-${++jobSequence}`,
    state: "done",
    createdAt: "2026-12-02T00:00:00Z",
    endedAt: "2026-12-02T00:00:01Z",
    submission: { requestId: body.requestId, payloadDigest: `sha256:${"a".repeat(64)}` },
    spec: {
      name: "Fixture calibration",
      benchmark: submitMode === "wrong" ? "wrong-setup" : body.benchmark,
      tasks: ["one"],
      methods: [{ name: "empty", agent: "empty" }],
      seeds: body.seeds,
      calibration: { noOracle: [], rescore: body.rescore },
    },
  });
  accepted.set(body.requestId, job);
  return job;
};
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
  if (path === "/api/v1/bench/calibrations" && route.request().method() === "POST") {
    const body = route.request().postDataJSON() as CalibrationRequestInput;
    calibrationRequests.push(structuredClone(body));
    if (submitMode === "held") {
      calibrationHeld.resolve();
      await calibrationRelease.promise;
    }
    if (submitMode === "conflict")
      return route.fulfill({
        status: 409,
        json: { error: "Explicit calibration request conflict" },
      });
    if (submitMode === "fail")
      return route.fulfill({
        status: 503,
        json: { error: "Explicit uncertain calibration response" },
      });
    const job = calibrationJob(body);
    return submitMode === "lost"
      ? route.fulfill({ status: 503, json: { error: "Explicit lost accepted response" } })
      : route.fulfill({ json: job });
  }
  if (path.startsWith("/api/v1/bench/submissions/"))
    return route.fulfill({ json: { job: accepted.get(path.split("/").at(-1) ?? "") ?? null } });
  if (path.startsWith("/api/v1/bench/jobs/")) {
    const id = path.split("/")[5];
    const job = [...accepted.values()].find((job) => job.id === id);
    if (path.endsWith("/reports")) return route.fulfill({ json: { reports: [] } });
    return job
      ? route.fulfill({ json: { job, trials: [], summary: [] } })
      : route.fulfill({ status: 404, json: { error: "Missing fixture Job" } });
  }
  if (path === "/api/v1/bench/usage") return route.fulfill({ json: { jobs: [], rows: [] } });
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
  const firstReceipt = await page.locator(".read-status time").getAttribute("datetime");
  failRead = true;
  await page.getByRole("button", { name: "Refresh library", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Showing the last loaded library" }).waitFor();
  assert.equal(await page.locator(".read-status time").getAttribute("datetime"), firstReceipt);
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
  fixture.listingError = null;
  const startCalibration = async (beforeSend?: () => Promise<void>) => {
    await page.goto(`${base}/benchmarks?mode=local&open=fixture-setup`);
    await page.getByRole("button", { name: "Calibrate", exact: true }).click();
    await page.getByLabel("Tasks", { exact: true }).fill("1");
    await page.getByLabel("Seeds", { exact: true }).fill("1");
    await page.getByText("Rescore from saved evidence afterwards", { exact: true }).click();
    await beforeSend?.();
    await page.getByRole("button", { name: "Start calibration", exact: true }).click();
    await page.getByRole("heading", { name: "Calibration request", exact: true }).waitFor();
    const id = new URL(page.url()).searchParams.get("requestId");
    assert(id);
    return { id, href: page.url() };
  };
  const recovery = page.getByRole("region", { name: "Evaluation request recovery", exact: true });
  const original = await startCalibration();
  await recovery.getByText("Explicit uncertain calibration response", { exact: true }).waitFor();
  const savedBody = structuredClone(calibrationRequests.at(-1));
  assert.equal(calibrationRequests.length, 1);
  await page.reload();
  await recovery.getByText("Up to 1 sampled tasks", { exact: true }).waitFor();
  assert.equal(calibrationRequests.length, 1);
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    assert(await recovery.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await page.screenshot({ path: join(output, `calibration-recovery-${theme}.png`) });
  }
  submitMode = "accept";
  await recovery.getByRole("button", { name: "Retry same request", exact: true }).click();
  await page.waitForURL(/\/bench\/accepted-calibration-/);
  assert.deepEqual(calibrationRequests.at(-1), savedBody);
  assert.equal(accepted.size, 1);
  await page.goto(original.href);
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  accepted.delete(original.id);
  await recovery.getByRole("button", { name: "Check result", exact: true }).click();
  await recovery.getByText("Evaluation no longer available", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
    0,
  );
  checks.push(
    "Calibration original inputs survive refresh, retry through the same identity, and retain a no-retry receipt after deletion; 320px themes checked",
  );

  submitMode = "lost";
  const lost = await startCalibration(async () => {
    await page.getByLabel("Seeds", { exact: true }).fill("2");
  });
  await recovery.getByText("Explicit lost accepted response", { exact: true }).waitFor();
  await recovery.getByRole("button", { name: "Check result", exact: true }).click();
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("link", { name: "Open evaluation", exact: true }).getAttribute("href"),
    `/bench/${accepted.get(lost.id)?.id}`,
  );
  checks.push(
    "A lost accepted calibration response is found by exact request lookup without resubmitting",
  );

  await page.goto(original.href);
  await recovery.getByText("Evaluation no longer available", { exact: true }).waitFor();
  const switchTarget = new URL(lost.href);
  switchTarget.searchParams.delete("requestJob");
  await page.evaluate((href) => {
    history.pushState(null, "", href);
    dispatchEvent(new PopStateEvent("popstate"));
  }, switchTarget.href);
  await recovery.getByText(lost.id, { exact: true }).waitFor();
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("link", { name: "Open evaluation", exact: true }).getAttribute("href"),
    `/bench/${accepted.get(lost.id)?.id}`,
  );
  assert.equal(
    await recovery
      .locator("dt")
      .filter({ hasText: /^Seeds$/ })
      .evaluate((el) => el.nextElementSibling?.textContent),
    "2",
  );
  checks.push(
    "Switching request URLs within the catalog resets the previous receipt and original inputs",
  );

  submitMode = "held";
  const heldRequest = await startCalibration();
  await calibrationHeld.promise;
  await recovery.getByRole("button", { name: "Submitting…", exact: true }).waitFor();
  assert(await recovery.getByRole("button", { name: "Submitting…", exact: true }).isDisabled());
  await page.getByRole("link", { name: "All benchmarks", exact: true }).click();
  calibrationRelease.resolve();
  await page.waitForTimeout(250);
  assert.equal(new URL(page.url()).pathname, "/benchmarks");
  assert.equal(new URL(page.url()).searchParams.has("requestId"), false);
  await page.goto(heldRequest.href);
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  checks.push(
    "Pending calibration suppresses duplicate submission and a late reply cannot navigate away from the library; returning finds it",
  );

  submitMode = "fail";
  await startCalibration(async () => {
    await page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("Explicit storage denial", "QuotaExceededError");
      };
    });
  });
  await recovery.getByText("Explicit uncertain calibration response", { exact: true }).waitFor();
  await recovery
    .getByText("This browser could not save the request body.", { exact: false })
    .waitFor();
  assert(
    await recovery.getByRole("button", { name: "Retry same request", exact: true }).isVisible(),
  );
  const count = calibrationRequests.length;
  await page.reload();
  await recovery.getByText("The original request body is unavailable", { exact: false }).waitFor();
  assert.equal(
    await recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
    0,
  );
  assert.equal(calibrationRequests.length, count);
  checks.push(
    "Denied browser storage keeps an in-memory retry while open and permits lookup only after refresh",
  );

  submitMode = "conflict";
  await startCalibration();
  await recovery.getByText("Explicit calibration request conflict", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
    0,
  );
  submitMode = "wrong";
  await startCalibration();
  await recovery.getByText("The returned Job does not match", { exact: false }).waitFor();
  await recovery.getByRole("button", { name: "Check result", exact: true }).click();
  await recovery.getByText("Request result changed", { exact: true }).waitFor();
  assert.equal(
    await recovery.getByRole("button", { name: "Retry same request", exact: true }).count(),
    0,
  );
  assert.equal(
    await recovery.getByRole("link", { name: "Open evaluation", exact: true }).count(),
    0,
  );
  checks.push("Conflicting or mismatched calibration results stop replay and navigation");

  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ result: "passed", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), errors, unexpected, checks }, null, 2),
  );
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true });
  console.error(`Catalog recovery artifacts: ${output}`);
  throw error;
} finally {
  calibrationRelease.resolve();
  release.resolve();
  await browser.close();
  await server.close();
}
