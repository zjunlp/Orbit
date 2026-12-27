// Chromium with explicit catalog replies; no adapter checks, registrations or experiments.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchCapabilities,
  BenchCatalog,
  BenchJob,
  CalibrationRequest,
  type CalibrationRequestInput,
  SamplePlan,
} from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { contentDigest } from "../../../orbit/src/lib/content-digest.ts";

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
let submitMode: "fail" | "accept" | "lost" | "held" | "conflict" | "claimed" | "wrong" = "fail";
const calibrationHeld = Promise.withResolvers<void>();
const calibrationRelease = Promise.withResolvers<void>();
let conflictHeld = Promise.withResolvers<void>();
let conflictRelease = Promise.withResolvers<void>();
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
    if (submitMode === "claimed" || submitMode === "conflict") {
      assert(!("policyRef" in body));
      calibrationJob({ ...body, seeds: 2 });
      conflictHeld.resolve();
      await conflictRelease.promise;
    }
    if (submitMode === "claimed") {
      return route.fulfill({
        status: 400,
        json: { error: "requestId already belongs to a different evaluation request" },
      });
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
  await page.getByRole("heading", { name: "Benchmarks", exact: true }).waitFor();
  assert.equal(await page.locator(".catalog-task-checks").count(), 0);
  assert.equal(rechecks, 3);
  assert(reads > rechecks);
  checks.push(
    "Leaving local setups while requesting checks cannot attach a late reply to the library",
  );
  fixture.listingError = null;
  const selected = page.getByRole("region", { name: "Selected local setup", exact: true });
  const beforeSelectionChecks = rechecks;
  await page.goto(
    `${base}/benchmarks?mode=local&open=fixture-setup&ptab=calibration&q=absent&ev=real&domains=science&sort=recent`,
  );
  await selected.getByText("Hidden by current filters.", { exact: true }).waitFor();
  assert.equal(await page.locator(".benchmark-card").count(), 0);
  assert.equal(new URL(page.url()).searchParams.get("open"), "fixture-setup");
  await selected.getByRole("button", { name: "Show selected setup", exact: true }).click();
  const selectedCard = page.getByRole("article", { name: "Setup fixture-setup", exact: true });
  await page.waitForFunction(() => document.activeElement?.matches(".benchmark-card.is-open"));
  assert.equal(new URL(page.url()).searchParams.get("q"), null);
  assert.equal(new URL(page.url()).searchParams.get("domains"), null);
  assert.equal(new URL(page.url()).searchParams.get("ev"), null);
  assert.equal(new URL(page.url()).searchParams.get("setup"), "fixture-setup");
  assert.equal(new URL(page.url()).searchParams.get("ptab"), "calibration");
  assert.equal(new URL(page.url()).searchParams.get("sort"), "recent");
  assert(
    await selectedCard.evaluate(
      (el) =>
        el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < innerHeight / 2,
    ),
  );
  checks.push(
    "A hidden URL selection stays explicit; Show selected setup clears named filters, retains the selected evidence tab and sort, and focuses its card",
  );

  await page.goto(
    `${base}/benchmarks?mode=local&open=fixture-setup&view=matrix&ptab=calibration&q=fixture`,
  );
  await selected
    .getByText("Details are available in the card and list views.", { exact: true })
    .waitFor();
  await selected.getByRole("button", { name: "Open setup card", exact: true }).click();
  await page.waitForFunction(() => document.activeElement?.matches(".benchmark-card.is-open"));
  assert.equal(new URL(page.url()).searchParams.get("q"), "fixture");
  assert.equal(new URL(page.url()).searchParams.get("view"), null);
  await selected.getByRole("button", { name: "Jump to setup", exact: true }).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.matches(".benchmark-card.is-open"));
  const beforePollTop = await selectedCard.evaluate((el) => el.getBoundingClientRect().top);
  await page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/bench/catalog",
  );
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert(await selectedCard.evaluate((el) => el === document.activeElement));
  assert(
    Math.abs(
      (await selectedCard.evaluate((el) => el.getBoundingClientRect().top)) - beforePollTop,
    ) < 2,
  );
  checks.push(
    "Matrix selection opens its existing card without clearing search; keyboard jump focuses the setup, and polling does not steal focus or reset scroll",
  );

  catalog.entries = [];
  await page.goto(`${base}/benchmarks?mode=local&open=fixture-setup&ptab=calibration&q=fixture`);
  await selected.getByText("Not found in the last loaded local setups.", { exact: true }).waitFor();
  failRead = true;
  await selected.getByRole("button", { name: "Refresh selected setup", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Showing the last loaded local setups" })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("open"), "fixture-setup");
  catalog.entries = [fixture];
  failRead = false;
  await selected.getByRole("button", { name: "Refresh selected setup", exact: true }).click();
  await selected.getByRole("button", { name: "Jump to setup", exact: true }).waitFor();
  assert.equal(rechecks, beforeSelectionChecks);
  assert.equal(calibrationRequests.length, 0);
  await selected.getByRole("button", { name: "Clear selection", exact: true }).click();
  assert.equal(await selected.count(), 0);
  assert(
    await page
      .getByRole("searchbox", { name: "Search benchmarks" })
      .evaluate((el) => el === document.activeElement),
  );
  assert.equal(new URL(page.url()).searchParams.get("open"), null);
  assert.equal(new URL(page.url()).searchParams.get("ptab"), null);
  assert.equal(new URL(page.url()).searchParams.get("q"), "fixture");
  checks.push(
    "Missing selections preserve their URL through failed reads and recover after refresh; clearing selection retains filters without rechecking adapters or starting calibration",
  );

  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(`${base}/benchmarks?mode=local&open=${"missing-setup-".repeat(12)}`);
    await selected
      .getByText("Not found in the last loaded local setups.", { exact: true })
      .waitFor();
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await selected.scrollIntoViewIfNeeded();
    assert(await selected.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(
      await selected
        .getByRole("button")
        .evaluateAll((buttons) =>
          buttons.every((button) => button.getBoundingClientRect().height >= 44),
        ),
    );
    await page.screenshot({ path: join(output, `selected-setup-${theme}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 960 });
  checks.push("Long missing setup identities and recovery actions fit 320px in both themes");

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
  const original = await startCalibration(async () => {
    const submit = page.getByRole("button", { name: "Start calibration", exact: true });
    await page.getByLabel("Tasks", { exact: true }).fill("101");
    assert(await submit.isDisabled());
    await page.getByLabel("Tasks", { exact: true }).fill("1");
    await page.getByLabel("Suite", { exact: true }).selectOption("fixture");
    await page.getByLabel("Seeds", { exact: true }).fill("1.5");
    assert(await submit.isDisabled());
    await page.getByLabel("Seeds", { exact: true }).fill("1");
  });
  await recovery.getByText("Explicit uncertain calibration response", { exact: true }).waitFor();
  const savedBody = structuredClone(calibrationRequests.at(-1));
  assert.equal(calibrationRequests.length, 1);
  await page.reload();
  await recovery.getByText("Up to 1 sampled task", { exact: true }).waitFor();
  await recovery.getByText("fixture", { exact: true }).waitFor();
  await recovery.getByRole("button", { name: "Copy request ID", exact: true }).waitFor();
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
  const readsBeforeRecovery = reads;
  await page.goto(original.href);
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  assert.equal(reads, readsBeforeRecovery, "Recovery only needs the exact submission lookup");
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

  const leaveRecovery = async () => {
    await page.getByRole("link", { name: "All benchmarks", exact: true }).click();
    await page.getByRole("heading", { name: "Fixture benchmark", exact: true }).waitFor();
  };
  const submitting = recovery.getByRole("button", { name: "Submitting…", exact: true });
  submitMode = "held";
  const heldRequest = await startCalibration();
  await calibrationHeld.promise;
  await submitting.waitFor();
  assert(await submitting.isDisabled());
  await leaveRecovery();
  await page.goBack();
  await submitting.waitFor();
  assert(await submitting.isDisabled());
  assert.equal(await recovery.getByRole("button", { name: "Retry same request" }).count(), 0);
  await leaveRecovery();
  const response = page.waitForResponse((r) => r.url().endsWith("/bench/calibrations"));
  calibrationRelease.resolve();
  await (await response).finished();
  assert.equal(calibrationRequests.filter((body) => body.requestId === heldRequest.id).length, 1);
  assert.equal(new URL(page.url()).pathname, "/benchmarks");
  assert.equal(new URL(page.url()).searchParams.has("requestId"), false);
  await page.goto(heldRequest.href);
  await recovery.getByText("Evaluation found", { exact: true }).waitFor();
  checks.push(
    "Pending calibration suppresses duplicate submission and a late reply cannot navigate away from the library; returning finds it",
  );

  const blockStorage = () =>
    page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("Explicit storage denial", "QuotaExceededError");
      };
    });
  submitMode = "fail";
  await startCalibration(blockStorage);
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

  for (const mode of ["claimed", "conflict"] as const) {
    submitMode = mode;
    conflictHeld = Promise.withResolvers<void>();
    conflictRelease = Promise.withResolvers<void>();
    const conflict = await startCalibration(mode === "claimed" ? blockStorage : undefined);
    await conflictHeld.promise;
    if (mode === "claimed") {
      await leaveRecovery();
      await page.goBack();
      await submitting.waitFor();
      assert(await submitting.isDisabled());
    }
    await recovery.getByRole("button", { name: "Check result", exact: true }).click();
    await recovery
      .getByText("Waiting for the daemon to confirm the inputs.", { exact: false })
      .waitFor();
    assert.equal(await recovery.getByRole("link", { name: "Open evaluation" }).count(), 0);
    assert.equal(new URL(page.url()).searchParams.has("requestJob"), false);
    conflictRelease.resolve();
    await recovery
      .getByText(
        mode === "claimed"
          ? "requestId already belongs to a different evaluation request"
          : "Explicit calibration request conflict",
        { exact: true },
      )
      .waitFor();
    const attempts: number = calibrationRequests.length;
    for (const refresh of [false, true]) {
      if (refresh) await page.reload();
      await recovery.getByText("Request ID conflict", { exact: true }).waitFor();
      assert.equal(await recovery.getByRole("link", { name: "Open evaluation" }).count(), 0);
      assert.equal(
        await recovery.getByRole("link", { name: "Review original setup" }).count(),
        mode === "claimed" && refresh ? 0 : 1,
      );
      assert.equal(new URL(page.url()).searchParams.get("requestConflict"), "1");
      assert.equal(await recovery.getByRole("button", { name: "Check result" }).count(), 0);
      assert.equal(await recovery.getByRole("button", { name: "Retry same request" }).count(), 0);
      assert.equal(new URL(page.url()).searchParams.has("requestJob"), false);
      assert.equal(new URL(page.url()).searchParams.get("requestId"), conflict.id);
      assert.equal(calibrationRequests.length, attempts);
    }
    if (mode === "conflict") {
      await page.goto(`${base}/bench?tab=catalog&requestId=${conflict.id.toUpperCase()}`);
      await recovery.getByText("Request ID conflict", { exact: true }).waitFor();
      assert.equal(await recovery.getByRole("link", { name: "Open evaluation" }).count(), 0);
      assert.equal(calibrationRequests.length, attempts);
    }
  }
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

  fixture.listing = {
    ...savedListing,
    capabilities: BenchCapabilities.parse({
      methods: ["policy"],
      conditions: {},
      scoreKind: "binary",
      rescore: "evidence",
      embodied: {
        profile: "fixture",
        observationMap: {},
        batch: { maxEpisodes: 5 },
        semanticProfile: {
          id: "fixture",
          observations: {},
          action: {
            semantic: "control",
            shape: [1],
            controller: "native",
            frame: "world",
            unit: "normalized",
            rotation: "none",
            gripper: "native",
          },
        },
      },
    }),
  };
  const policyPlan = (taskId: string, count = 2) => {
    const items = Array.from({ length: count }, (_, index) => {
      const content = {
        taskId,
        benchmarkProfile: "fixture",
        initialStateId: String(index),
        initialStateDigest: `sha256:${"a".repeat(64)}`,
        environmentSeed: 7,
        policySeed: 0,
        repetition: 0,
      };
      return { ...content, sampleId: contentDigest(content) };
    });
    return SamplePlan.parse({ version: 1, items, digest: contentDigest(items) });
  };
  const oldPlan = policyPlan("old-task");
  const newPlan = policyPlan("new-task", 3);
  submitMode = "fail";
  await page.goto(`${base}/benchmarks?mode=local&open=fixture-setup`);
  await page.getByRole("button", { name: "Calibrate", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Calibrate fixture-setup", exact: true });
  const file = dialog.getByLabel("Frozen sample plan", { exact: true });
  const startPolicy = dialog.getByRole("button", { name: "Start calibration", exact: true });
  await dialog.getByLabel("Registered policy", { exact: true }).fill("fixture-policy");
  await page.evaluate(() => {
    const original = File.prototype.text;
    const pending = new Map<string, () => void>();
    const reads: string[] = [];
    const completed: string[] = [];
    Reflect.set(window, "calibrationFileCompleted", completed);
    Reflect.set(window, "calibrationFileReads", reads);
    Reflect.set(window, "releaseCalibrationFile", (name: string) => pending.get(name)?.());
    File.prototype.text = function () {
      reads.push(this.name);
      if (this.name.startsWith("held-"))
        return new Promise<string>((resolve, reject) => {
          pending.set(this.name, () => {
            void original.call(this).then((text) => {
              completed.push(this.name);
              resolve(text);
            }, reject);
          });
        });
      if (this.name === "unreadable.json")
        return Promise.reject(new Error("Explicit file read failure"));
      return original.call(this);
    };
  });
  await file.setInputFiles({
    name: "old.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(oldPlan)),
  });
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("button")).some(
      (button) => button.textContent === "Start calibration" && !button.disabled,
    ),
  );
  await file.setInputFiles({
    name: "held-new.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(newPlan)),
  });
  await page.waitForFunction(() =>
    Reflect.get(window, "calibrationFileReads").includes("held-new.json"),
  );
  assert(
    await startPolicy.isDisabled(),
    "Reading a replacement sample plan must disable submission of the previous plan",
  );
  await dialog.getByText("Reading sample plan…", { exact: true }).waitFor();
  assert.equal(
    await dialog.getByRole("region", { name: "Selected sample plan", exact: true }).count(),
    0,
  );
  await page.evaluate(() => Reflect.get(window, "releaseCalibrationFile")("held-new.json"));
  const planReview = dialog.getByRole("region", { name: "Selected sample plan", exact: true });
  await planReview.getByText("3 frozen episodes in file order", { exact: true }).waitFor();
  assert.equal(await planReview.locator("li").count(), 3);
  assert(!(await startPolicy.isDisabled()));
  const policyPosts = calibrationRequests.length;
  const upload = (name: string, contents: string) =>
    file.setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(contents) });
  await upload("held-obsolete.json", JSON.stringify(oldPlan));
  await page.waitForFunction(() =>
    Reflect.get(window, "calibrationFileReads").includes("held-obsolete.json"),
  );
  await upload("latest.json", JSON.stringify(newPlan));
  await planReview.getByText("latest.json", { exact: true }).waitFor();
  await page.evaluate(() => Reflect.get(window, "releaseCalibrationFile")("held-obsolete.json"));
  await page.waitForFunction(() =>
    Reflect.get(window, "calibrationFileCompleted").includes("held-obsolete.json"),
  );
  await page.waitForTimeout(80);
  await planReview.getByText("3 frozen episodes in file order", { exact: true }).waitFor();
  assert.equal(await planReview.getByText("old-task", { exact: true }).count(), 0);
  checks.push(
    "Replacing a policy sample file disables submission while reading and ignores an older delayed completion; the review retains file order and episode count",
  );

  for (const [name, contents, error] of [
    ["invalid.json", "{", "must be valid JSON"],
    ["shape.json", "{}", "version 1 frozen sample plan"],
    ["one.json", JSON.stringify(policyPlan("one-task", 1)), "2–5 episodes"],
    ["six.json", JSON.stringify(policyPlan("six-task", 6)), "2–5 episodes"],
    ["oversized.json", " ".repeat(1024 * 1024 + 1), "no larger than 1 MiB"],
    ["unreadable.json", JSON.stringify(newPlan), "Explicit file read failure"],
  ]) {
    await upload(name as string, contents as string);
    await dialog.getByRole("alert").filter({ hasText: error }).waitFor();
    assert(await startPolicy.isDisabled());
    assert.equal(await planReview.count(), 0);
    assert.equal(calibrationRequests.length, policyPosts);
    await upload("latest.json", JSON.stringify(newPlan));
    await planReview.getByText("latest.json", { exact: true }).waitFor();
  }
  const budgetField = dialog.getByLabel("Total budget (minutes)", { exact: true });
  for (const value of ["0", "31"]) {
    await budgetField.fill(value);
    await dialog.getByRole("alert").filter({ hasText: "above 0 and at most 30" }).waitFor();
    assert(await startPolicy.isDisabled());
  }
  await budgetField.fill("3.5");
  assert(!(await startPolicy.isDisabled()));
  await dialog.getByLabel("Registered policy", { exact: true }).fill("   ");
  assert(await startPolicy.isDisabled());
  await dialog.getByLabel("Registered policy", { exact: true }).fill(" fixture-policy ");
  await file.setInputFiles([]);
  assert(await startPolicy.isDisabled());
  assert.equal(await planReview.count(), 0);
  await upload("latest.json", JSON.stringify(newPlan));
  await planReview.getByText("latest.json", { exact: true }).waitFor();
  await planReview.getByText("Plan digest", { exact: true }).click();
  await planReview.getByText(newPlan.digest, { exact: true }).waitFor();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    assert(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    const actions = await dialog.locator(".dialog-f").boundingBox();
    assert(actions && actions.y >= 0 && actions.y + actions.height <= 900);
    assert(await planReview.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    await page.screenshot({ path: join(output, `policy-plan-${theme}.png`) });
  }
  checks.push(
    "Invalid, oversized, unreadable or cleared sample files cannot reuse a previous plan; invalid budgets and blank policy names are blocked; 320px plan review checked",
  );

  await upload("held-closed.json", JSON.stringify(oldPlan));
  await page.waitForFunction(() =>
    Reflect.get(window, "calibrationFileReads").includes("held-closed.json"),
  );
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Calibrate", exact: true }).click();
  await dialog.getByLabel("Registered policy", { exact: true }).fill(" fixture-policy ");
  await upload("latest.json", JSON.stringify(newPlan));
  await planReview.getByText("latest.json", { exact: true }).waitFor();
  await page.evaluate(() => Reflect.get(window, "releaseCalibrationFile")("held-closed.json"));
  await page.waitForFunction(() =>
    Reflect.get(window, "calibrationFileCompleted").includes("held-closed.json"),
  );
  await page.waitForTimeout(80);
  await planReview.getByText("3 frozen episodes in file order", { exact: true }).waitFor();
  await startPolicy.click();
  await recovery.getByText("Explicit uncertain calibration response", { exact: true }).waitFor();
  const submittedPolicy = calibrationRequests.at(-1);
  assert(submittedPolicy && "policyRef" in submittedPolicy);
  assert.deepEqual(submittedPolicy.samplePlan, newPlan);
  assert.equal(submittedPolicy.policyRef, "fixture-policy");
  assert.equal(calibrationRequests.length, policyPosts + 1);
  await page.reload();
  await recovery.getByText("3 frozen episodes", { exact: true }).waitFor();
  await recovery.getByRole("button", { name: "Retry same request", exact: true }).click();
  await recovery.getByText("Explicit uncertain calibration response", { exact: true }).waitFor();
  assert.deepEqual(calibrationRequests.at(-1), submittedPolicy);
  assert.equal(calibrationRequests.length, policyPosts + 2);
  checks.push(
    "Closing a pending import cannot populate a later dialog; explicit submission and recovery retry retain the reviewed policy plan and request identity",
  );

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
  conflictRelease.resolve();
  release.resolve();
  await browser.close();
  await server.close();
}
