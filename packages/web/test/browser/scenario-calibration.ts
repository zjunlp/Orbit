// Real Chromium with synthetic API states; no Docker or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchJob,
  type ScenarioCalibration,
  type ScenarioCalibrationRequest,
  ScenarioCreated,
} from "@zjunlp/orbit/contracts";
import { chromium, type Page, type Route } from "playwright-core";
import { createServer } from "vite";

const output = await mkdtemp(join(tmpdir(), "orbit-scenario-calibration-browser-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
});
await server.listen();
const address = server.httpServer?.address();
assert(address && typeof address === "object");
const base = `http://127.0.0.1:${address.port}`;
const browser = await chromium.launch({
  ...(process.env.ORBIT_CHROMIUM_PATH ? { executablePath: process.env.ORBIT_CHROMIUM_PATH } : {}),
  args: ["--no-sandbox"],
});
const key = "orbit.scenario-builder.v1";
const scenario = (name: string, digest = "a".repeat(64)) =>
  ScenarioCreated.parse({
    name,
    directory: `/synthetic/${name}`,
    digest,
    image: "sha256:fixture",
    definition: { name, path: `/synthetic/${name}`, adapter: "scenario", config: { digest } },
    files: [],
    nextSteps: [],
  });
const first = scenario("calibration-a");
const second = scenario("calibration-b", "b".repeat(64));
const registrations = new Map([first, second].map((created) => [created.name, created]));
const jobs = new Map<string, BenchJob>();
const latest = new Map<string, ScenarioCalibration>();
const results = new Map<string, ScenarioCalibration>();
const requests: { name: string; body: ScenarioCalibrationRequest }[] = [];
const lookupReads = new Map<string, number>();
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let response: "success" | "lost-saved" | "lost-unsaved" | "held" | "conflict" | "wrong-result" =
  "success";
let held: Route | undefined;
let heldJob: BenchJob | undefined;
function clearHeld() {
  held = undefined;
  heldJob = undefined;
}
let lookupHold = "";
let heldLookup: Route | undefined;
function accepted(name: string, requestId: string, digest: string) {
  const created = registrations.get(name);
  assert(created);
  return BenchJob.parse({
    id: `calibration-${requests.length}`,
    submission: { requestId, payloadDigest: `sha256:${"c".repeat(64)}` },
    spec: {
      benchmark: name,
      tasks: ["one"],
      methods: [
        { name: "empty", agent: "empty" },
        { name: "wrong", agent: "empty" },
        { name: "oracle", agent: "oracle" },
      ],
      seeds: 2,
      options: { scenarioControl: "v1" },
      calibration: { rescore: true, noOracle: [] },
    },
    benchmarkSnapshot: {
      ...created.definition,
      config: { digest },
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    folder: "",
    metrics: [],
    state: "done",
    createdAt: "2026-12-01T01:00:00.000Z",
    endedAt: "2026-12-01T01:01:00.000Z",
  });
}
function record(job: BenchJob, passed = true) {
  assert(job.submission);
  jobs.set(job.submission.requestId, job);
  const result: ScenarioCalibration = {
    job: job.id,
    benchmark: job.spec.benchmark,
    digest: String(job.benchmarkSnapshot?.config.digest),
    phase: "done",
    passed,
    checks: [],
  };
  latest.set(job.spec.benchmark, result);
  results.set(job.id, result);
}
async function mock(page: Page) {
  page.setDefaultTimeout(12_000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith("/stream"))
      return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
    if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [], next: null } });
    if (path === "/api/v1/benchmarks")
      return route.fulfill({
        json: { benchmarks: [...registrations.values()].map((value) => value.definition) },
      });
    const info = /^\/api\/v1\/benchmarks\/([^/]+)\/tasks$/.exec(path);
    if (info?.[1]) {
      const created = registrations.get(decodeURIComponent(info[1]));
      assert(created);
      return route.fulfill({
        json: {
          benchmark: created.definition,
          capabilities: { conditions: { image: created.image, scenarioDigest: created.digest } },
        },
      });
    }
    const history = /^\/api\/v1\/bench\/scenarios\/([^/]+)\/calibration$/.exec(path);
    if (history?.[1]) {
      const name = decodeURIComponent(history[1]);
      const created = registrations.get(name);
      assert(created);
      return route.fulfill({
        json: { benchmark: name, digest: created.digest, latest: latest.get(name) ?? null },
      });
    }
    const result = /^\/api\/v1\/bench\/scenarios\/calibrations\/([^/]+)$/.exec(path);
    if (result?.[1]) return route.fulfill({ json: results.get(decodeURIComponent(result[1])) });
    const lookup = /^\/api\/v1\/bench\/submissions\/([^/]+)$/.exec(path);
    if (lookup?.[1]) {
      lookupReads.set(lookup[1], (lookupReads.get(lookup[1]) ?? 0) + 1);
      if (lookup[1] === lookupHold) {
        heldLookup = route;
        return;
      }
      return route.fulfill({ json: { job: jobs.get(lookup[1]) ?? null } });
    }
    const submit = /^\/api\/v1\/bench\/scenarios\/([^/]+)\/calibrate$/.exec(path);
    if (submit?.[1]) {
      const name = decodeURIComponent(submit[1]);
      const body = route.request().postDataJSON() as ScenarioCalibrationRequest;
      requests.push({ name, body });
      assert(body.requestId && body.expectedDigest);
      if (body.expectedDigest !== registrations.get(name)?.digest)
        return route.fulfill({
          status: 400,
          json: { error: "Scenario changed since review. Reopen this version before calibrating." },
        });
      if (response === "conflict")
        return route.fulfill({ status: 409, json: { error: "Synthetic request conflict" } });
      const job = accepted(name, body.requestId, body.expectedDigest);
      if (response === "wrong-result") {
        job.spec.options = {};
        return route.fulfill({ status: 201, json: job });
      }
      if (response === "held") {
        held = route;
        heldJob = job;
        return;
      }
      if (response !== "lost-unsaved") record(job);
      if (response.startsWith("lost-")) return route.abort("failed");
      return route.fulfill({ status: 201, json: job });
    }
    unexpected.push(`${route.request().method()} ${path}`);
    return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
  });
}
async function seed(page: Page, created = first) {
  await page.goto(`${base}/evolution?tab=scenarios`);
  await page.evaluate(
    ({ key, created }) =>
      sessionStorage.setItem(
        key,
        JSON.stringify({
          form: { name: created.name, directory: created.directory, json: "", mode: "template" },
          created,
          job: "",
        }),
      ),
    { key, created },
  );
  await page.reload();
  await page.getByRole("button", { name: /^Run (calibration|checks again)$/ }).waitFor();
}
const wait = async (page: Page, condition: () => boolean) => {
  for (let n = 0; n < 100; n++) {
    if (condition()) return;
    await page.waitForTimeout(30);
  }
  throw new Error("Synthetic request was not observed");
};
const requestId = (page: Page) => {
  const id = new URL(page.url()).searchParams.get("calibrationRequest");
  assert(id);
  return id;
};
const recovery = (page: Page) => page.getByRole("region", { name: "Calibration request recovery" });
const start = (page: Page) =>
  page.getByRole("button", { name: /^Run (calibration|checks again)$/ }).click();
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
await mock(page);
try {
  await seed(page);
  registrations.set(first.name, scenario(first.name, "d".repeat(64)));
  await start(page);
  await recovery(page)
    .getByRole("alert")
    .filter({ hasText: "Scenario changed since review" })
    .waitFor();
  assert.equal(requests.at(-1)?.body.expectedDigest, first.digest);
  assert.equal(await page.getByText(/This version is ready/).count(), 0);
  assert.equal(jobs.size, 0);
  checks.push(
    "Replacing D1 with D2 after review sends D1's expected digest and never presents D2 as D1 ready",
  );
  registrations.set(first.name, first);
  response = "held";
  clearHeld();
  await seed(page);
  await start(page);
  await wait(page, () => Boolean(held));
  assert(held && heldJob);
  const initiallyPending = requestId(page);
  await wait(page, () => Boolean(lookupReads.get(initiallyPending)));
  await page.getByRole("button", { name: "Check calibration result", exact: true }).waitFor();
  record(heldJob);
  await held.fulfill({ status: 201, json: heldJob });
  await page.getByText("Calibration found", { exact: true }).waitFor();
  assert((lookupReads.get(initiallyPending) ?? 0) >= 2);
  assert.equal(await page.getByText("Calibration no longer available", { exact: true }).count(), 0);
  checks.push(
    "A null lookup before POST acceptance is automatically refreshed when the Job arrives",
  );
  latest.clear();
  results.clear();
  jobs.clear();
  response = "lost-saved";
  await seed(page);
  await start(page);
  await recovery(page).getByRole("alert").waitFor();
  const savedId = requestId(page);
  const count = requests.length;
  await page.reload();
  await page.getByText("Calibration found", { exact: true }).waitFor();
  assert.equal(requests.length, count);
  assert.equal(requestId(page), savedId);
  await page.getByText(/This version is ready/).waitFor();
  const savedUrl = page.url();
  checks.push(
    "Lost response is recovered after refresh by exact GET lookup without a second calibration",
  );
  jobs.delete(savedId);
  await page.getByRole("button", { name: "Check calibration result", exact: true }).click();
  await page.getByText("Calibration no longer available", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  await page.reload();
  await page.getByText("Calibration no longer available", { exact: true }).waitFor();
  checks.push("A known removed calibration cannot be silently resubmitted after refresh");

  latest.clear();
  results.clear();
  response = "lost-unsaved";
  await seed(page);
  await start(page);
  await recovery(page).getByRole("alert").waitFor();
  const pendingId = requestId(page);
  const original = requests.at(-1);
  const pendingUrl = page.url();
  await page.evaluate(
    ({ key, created }) =>
      sessionStorage.setItem(
        key,
        JSON.stringify({
          form: { name: created.name, directory: created.directory, json: "", mode: "template" },
          created,
          job: "",
        }),
      ),
    { key, created: second },
  );
  await page.reload();
  await page
    .getByText("This request belongs to another scenario version.", { exact: false })
    .waitFor();
  await page.getByRole("button", { name: "Retry same calibration request", exact: true }).click();
  await recovery(page).getByRole("alert").waitFor();
  assert.deepEqual(requests.at(-1), original);
  assert.equal(requestId(page), pendingId);
  checks.push(
    "Retry preserves original name, digest, sample and ID after selecting a later scenario",
  );
  await page.evaluate(
    (id) => sessionStorage.removeItem(`orbit.scenario-calibration.v1:${id}`),
    pendingId,
  );
  const beforeMissing = requests.length;
  await page.reload();
  await page.getByText(/Only result lookup is available/).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  assert.equal(requests.length, beforeMissing);
  checks.push(
    "Missing saved inputs permits lookup only and never rebuilds a request from the current scenario",
  );

  for (const value of ["b".repeat(64), null]) {
    const result: ScenarioCalibration = {
      job: "wrong-version",
      benchmark: first.name,
      digest: value,
      phase: "done",
      passed: true,
      checks: [],
    };
    latest.set(first.name, result);
    results.set(result.job, result);
    await seed(page);
    await page.getByText(/This result does not identify the selected scenario version/).waitFor();
    assert.equal(await page.getByText("Sampled calibration passed", { exact: true }).count(), 0);
    assert.equal(await page.getByText(/This version is ready/).count(), 0);
  }
  checks.push("D2 and legacy missing-digest poll responses cannot mark D1 ready");

  latest.clear();
  results.clear();
  response = "held";
  clearHeld();
  await seed(page);
  await start(page);
  await wait(page, () => Boolean(held));
  assert(held && heldJob);
  const oldRoute = held;
  const oldJob = heldJob;
  const oldId = requestId(page);
  await page.getByLabel("Continue an existing scenario", { exact: true }).selectOption(second.name);
  await page.getByRole("heading", { name: second.name, exact: true }).waitFor();
  record(oldJob);
  await oldRoute.fulfill({ status: 201, json: oldJob });
  await page.waitForTimeout(100);
  assert.equal(new URL(page.url()).searchParams.has("calibrationRequest"), false);
  assert.equal(await page.getByText(/This version is ready/).count(), 0);
  await page.goto(`${base}/evolution?tab=scenarios&calibrationRequest=${oldId}`);
  await page.getByText("Calibration found", { exact: true }).waitFor();
  await page.getByText(/This request belongs to another scenario version/).waitFor();
  checks.push(
    "A late accepted POST persists its own receipt without switching a newly selected scenario",
  );

  response = "success";
  latest.clear();
  results.clear();
  await seed(page);
  await start(page);
  await page.getByText(/This version is ready/).waitFor();
  await page.getByText("Calibration found", { exact: true }).waitFor();
  const originalId = requestId(page);
  const oldAccepted = jobs.get(originalId);
  assert(oldAccepted);
  const originalUrl = page.url();
  const beforeNew = requests.length;
  await page.getByRole("button", { name: "Return to scenario", exact: true }).click();
  assert.equal(requests.length, beforeNew);
  await start(page);
  await page.getByText(/This version is ready/).waitFor();
  assert.notEqual(requestId(page), originalId);
  checks.push(
    "Returning to the scenario never submits; an explicit new calibration gets a fresh request ID",
  );
  const oldResult = results.get(oldAccepted.id);
  assert(oldResult);
  const newer = { ...oldResult, job: "newer-failed", passed: false };
  latest.set(first.name, newer);
  results.set(newer.job, newer);
  await page.goto(originalUrl);
  await page.getByText("Calibration needs attention", { exact: true }).waitFor();
  assert.equal(await page.getByText(/This version is ready/).count(), 0);
  checks.push(
    "Recovering an older pass never replaces the newest failed calibration for the same digest",
  );

  for (const failure of ["blocked", "quota"] as const) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const target = await context.newPage();
    await mock(target);
    latest.clear();
    results.clear();
    response = "lost-unsaved";
    await seed(target);
    await target.evaluate((kind) => {
      if (kind === "blocked")
        Object.defineProperty(window, "sessionStorage", {
          configurable: true,
          get: () => {
            throw new DOMException("Synthetic blocked storage", "SecurityError");
          },
        });
      else
        Storage.prototype.setItem = () => {
          throw new DOMException("Synthetic quota", "QuotaExceededError");
        };
    }, failure);
    await start(target);
    await recovery(target).getByRole("alert").waitFor();
    const frozen = requests.at(-1);
    const failedId = requestId(target);
    await target
      .getByRole("button", { name: "Retry same calibration request", exact: true })
      .click();
    await recovery(target).getByRole("alert").waitFor();
    assert.deepEqual(requests.at(-1), frozen);
    await target.addInitScript(() =>
      Object.defineProperty(window, "sessionStorage", {
        configurable: true,
        get: () => {
          throw new DOMException("Synthetic blocked storage", "SecurityError");
        },
      }),
    );
    const before = requests.length;
    await target.reload();
    await target.getByText(/Only result lookup is available/).waitFor();
    assert.equal(requestId(target), failedId);
    assert.equal(requests.length, before);
    assert.equal(
      await target.getByRole("button", { name: "Retry same calibration request" }).count(),
      0,
    );
    assert(await target.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const theme of ["dark", "light"]) {
      await target.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await target.screenshot({ path: join(output, `${failure}-${theme}.png`), fullPage: true });
    }
    await context.close();
    checks.push(
      `${failure} storage allows in-memory exact retry and only lookup after refresh; mobile layout fits`,
    );
  }
  const blockedContext = await browser.newContext();
  const blockedPage = await blockedContext.newPage();
  await mock(blockedPage);
  latest.clear();
  results.clear();
  response = "wrong-result";
  await seed(blockedPage);
  await blockedPage.evaluate(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  await start(blockedPage);
  await recovery(blockedPage)
    .getByRole("alert")
    .filter({ hasText: "control calibration" })
    .waitFor();
  assert(new URL(blockedPage.url()).searchParams.get("calibrationJob"));
  assert.equal(
    await blockedPage.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  await blockedPage.addInitScript(() =>
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("Synthetic blocked storage", "SecurityError");
      },
    }),
  );
  const beforeInvalid = requests.length;
  await blockedPage.reload();
  await blockedPage.getByText("Calibration no longer available", { exact: true }).waitFor();
  assert.equal(
    await blockedPage.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  assert.equal(requests.length, beforeInvalid);
  await blockedContext.close();
  checks.push(
    "An observed Job with invalid calibration metadata is retained without storage and cannot be resent after refresh",
  );
  response = "lost-unsaved";
  latest.clear();
  results.clear();
  await seed(page);
  await start(page);
  await recovery(page).getByRole("alert").waitFor();
  const badLookupId = requestId(page);
  const badLookupJob = accepted(first.name, badLookupId, first.digest);
  badLookupJob.spec.options = {};
  jobs.set(badLookupId, badLookupJob);
  await page.getByRole("button", { name: "Check calibration result", exact: true }).click();
  await page
    .getByText("This request does not identify a frozen scenario control calibration.", {
      exact: true,
    })
    .waitFor();
  await wait(
    page,
    () => new URL(page.url()).searchParams.get("calibrationJob") === badLookupJob.id,
  );
  assert.equal(
    await page.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  jobs.delete(badLookupId);
  await page.getByRole("button", { name: "Check calibration result", exact: true }).click();
  await page.getByText("Calibration no longer available", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  checks.push(
    "A mismatched Job observed by exact lookup remains known after deletion and cannot be retried",
  );
  response = "conflict";
  latest.clear();
  results.clear();
  await seed(page);
  await start(page);
  await page.getByText(/This request ID was rejected/).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Retry same calibration request" }).count(),
    0,
  );
  checks.push("Conflict does not rotate request identity or offer a changed-body retry");
  lookupHold = "00000000-0000-4000-8000-000000000011";
  await page.goto(`${base}/evolution?tab=scenarios&calibrationRequest=${lookupHold}`);
  await wait(page, () => Boolean(heldLookup));
  assert(heldLookup);
  await page.evaluate(() => {
    history.pushState(
      null,
      "",
      "/evolution?tab=scenarios&calibrationRequest=00000000-0000-4000-8000-000000000012",
    );
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.getByText(/Only result lookup is available/).waitFor();
  await heldLookup.fulfill({ json: { job: oldJob } });
  await page.waitForTimeout(100);
  assert.equal(requestId(page), "00000000-0000-4000-8000-000000000012");
  assert.equal(await page.getByRole("link", { name: "Open requested calibration" }).count(), 0);
  checks.push("A late lookup cannot change another request or its current scenario");
  assert(savedUrl && pendingUrl);
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ kind: "synthetic-api-real-chromium", checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page.screenshot({ path: join(output, "failure.png"), fullPage: true });
  await writeFile(
    join(output, "failed-checks.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.error(`Browser evidence: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
