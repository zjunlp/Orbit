// Real Chromium with explicit preparation replies. No downloads, Docker, registration or model execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PreparationCatalog, PreparationStatus } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-preparation-browser-"));
const checks: string[] = [],
  errors: string[] = [],
  unexpected: string[] = [];
const recipe = {
  id: "fixture",
  name: "Fixture benchmark",
  description: "Explicit preparation UI fixture",
  guide: "https://example.invalid/guide",
  resources: [
    {
      id: "data",
      label: "Original data",
      kind: "file",
      url: "https://example.invalid/data",
      access: "authorization",
      instructions: "Complete official access before downloading.",
      revision: "pinned-fixture-revision",
    },
  ],
  fields: [
    {
      id: "image",
      label: "Simulator image",
      kind: "image",
      help: "Use the prepared native image.",
    },
  ],
  steps: ["Review original resources", "Check inputs before registration"],
  registrationNames: [],
};
const catalog = PreparationCatalog.parse({
  directory: "/tmp/fixture-resources",
  recipes: [recipe, { ...recipe, id: "another", name: "Another benchmark" }],
});
function status(id: string, family = "fixture", state = "needs_input"): PreparationStatus {
  const running = state === "running";
  return PreparationStatus.parse({
    run: {
      ...conversationRun(id),
      state: running ? "running" : "succeeded",
      cleanup: running ? "pending" : "done",
      endedAt: running ? null : "2026-12-02T00:01:00Z",
    },
    family,
    state,
    registrations: [],
    resources: {},
    pending: running ? [] : ["Supply a prepared simulator image"],
    input: { directory: "/tmp/restored-destination", values: { image: "restored-image" } },
  });
}
let failCatalog = false,
  failStatus = false,
  holdSubmit = false,
  holdCancel = false;
let cleanupDone = false;
let submissions = 0,
  cancellations = 0;
const requests: unknown[] = [];
const submitted = Promise.withResolvers<void>(),
  releaseSubmit = Promise.withResolvers<void>();
const cancelled = Promise.withResolvers<void>(),
  releaseCancel = Promise.withResolvers<void>();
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
const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on("pageerror", (e) => errors.push(e.message));
await page.route("**/api/v1/**", async (route) => {
  const request = route.request(),
    path = new URL(request.url()).pathname;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/runs" && request.method() === "GET")
    return route.fulfill({ json: { runs: [], next: null } });
  if (path === "/api/v1/bench/resources" && request.method() === "GET")
    return failCatalog
      ? route.fulfill({ status: 503, json: { error: "Synthetic catalog unavailable" } })
      : route.fulfill({ json: catalog });
  if (path.startsWith("/api/v1/bench/preparations/") && request.method() === "GET") {
    const id = path.split("/").at(-1) as string;
    if (id === "missing")
      return route.fulfill({ status: 404, json: { error: "Preparation run not found: missing" } });
    if (failStatus)
      return route.fulfill({ status: 503, json: { error: "Synthetic status unavailable" } });
    if (id === "cleanup-record") {
      const record = status(id, "fixture", "cancelled");
      record.run.state = "cancelled";
      record.run.cleanup = cleanupDone ? "done" : "failed";
      return route.fulfill({ json: record });
    }
    return route.fulfill({
      json: status(
        id,
        id === "wrong-family" ? "another" : "fixture",
        id.startsWith("running") ? "running" : "needs_input",
      ),
    });
  }
  if (path.endsWith("/prepare") && request.method() === "POST") {
    submissions++;
    requests.push(request.postDataJSON());
    if (holdSubmit) {
      submitted.resolve();
      await releaseSubmit.promise;
    }
    return route.fulfill({ json: status(`created-${submissions}`, "fixture", "running").run });
  }
  if (path.endsWith("/cancel") && request.method() === "POST") {
    cancellations++;
    if (holdCancel) {
      cancelled.resolve();
      await releaseCancel.promise;
    }
    return route.fulfill({ json: status("running-cancel").run });
  }
  unexpected.push(`${request.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const base = `http://127.0.0.1:${address.port}`;
const go = async (query: string) => {
  await page.evaluate((path) => {
    history.pushState(null, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/benchmarks?mode=resources&${query}`);
};
try {
  const firstRead = page.waitForResponse((r) =>
    r.url().endsWith("/bench/preparations/wrong-family"),
  );
  await page.goto(`${base}/benchmarks?mode=resources&family=fixture&preparation=wrong-family`);
  await page.getByRole("heading", { name: "Fixture benchmark", exact: true }).waitFor();
  await (await firstRead).finished();
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
    "Unverified or mismatched records must not expose cancellation",
  );
  await page.getByRole("alert").filter({ hasText: "another" }).waitFor();
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  await page.getByRole("link", { name: "Open matching benchmark", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  checks.push(
    "Mismatched preparation identity cannot cancel or continue and offers the matching benchmark",
  );

  await go("family=fixture&preparation=missing");
  await page.getByRole("alert").filter({ hasText: "Preparation run not found" }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
  );
  assert.equal(submissions, 0);
  assert.equal(cancellations, 0);
  await page.getByRole("button", { name: "New preparation", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert(
    await page
      .getByRole("button", { name: "Download, prepare and register", exact: true })
      .isEnabled(),
  );
  checks.push(
    "Missing records expose retry and a new draft without cancelling or submitting a Run",
  );

  failCatalog = true;
  await page.reload();
  await page.getByRole("alert").filter({ hasText: "Synthetic catalog unavailable" }).waitFor();
  failCatalog = false;
  await page.getByRole("button", { name: "Retry benchmarks", exact: true }).click();
  await page.getByLabel("Download directory", { exact: true }).fill("/tmp/user-draft");
  await page.getByLabel("Simulator image", { exact: false }).fill("user-image");
  failCatalog = true;
  await page.getByRole("button", { name: "Refresh benchmarks", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Showing the last loaded benchmarks" }).waitFor();
  assert.equal(
    await page.getByLabel("Download directory", { exact: true }).inputValue(),
    "/tmp/user-draft",
  );
  assert.equal(await page.locator(".preparation-read-status time").count(), 1);
  failCatalog = false;
  await page.getByRole("button", { name: "Retry benchmarks", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "user-image",
  );
  checks.push(
    "Initial and refresh catalog failures recover with dated retained recipes and unchanged form inputs",
  );

  await go("family=fixture&preparation=existing");
  await page.getByRole("heading", { name: "Action needed", exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "restored-image",
  );
  await page.getByLabel("Simulator image", { exact: false }).fill("edited-image");
  failStatus = true;
  await page.getByRole("button", { name: "Refresh preparation", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Synthetic status unavailable" }).waitFor();
  assert(await page.getByRole("heading", { name: "Action needed", exact: true }).isVisible());
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  failStatus = false;
  await page.getByRole("button", { name: "Retry preparation", exact: true }).click();
  await page.getByRole("alert").waitFor({ state: "detached" });
  assert.equal(
    await page.getByLabel("Simulator image", { exact: false }).inputValue(),
    "edited-image",
  );
  assert(await page.getByRole("button", { name: "Continue preparation", exact: true }).isEnabled());
  checks.push(
    "Status retry retains the dated result and newer edits, and continuation requires a confirmed current record",
  );

  await page
    .getByRole("heading", { name: "Prepare a benchmark", exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "desktop.png") });
  for (const width of [320, 390])
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.locator(".preparation-actions").scrollIntoViewIfNeeded();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      assert(
        await page
          .locator(".preparation-page")
          .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      );
      await page.screenshot({ path: join(output, `mobile-${width}-${theme}.png`) });
    }
  checks.push("Sources, inputs, status and actions fit 320/390px in both themes");

  await page.setViewportSize({ width: 1280, height: 960 });
  await page.getByRole("button", { name: "New preparation", exact: true }).click();
  await page.getByLabel("Download directory", { exact: true }).fill("/tmp/submitted-draft");
  holdSubmit = true;
  await page.getByRole("button", { name: "Download, prepare and register", exact: true }).click();
  await submitted.promise;
  assert(await page.getByRole("button", { name: "Starting…", exact: true }).isDisabled());
  await page.locator("form").evaluate((form) => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.equal(submissions, 1);
  await page.getByRole("combobox", { name: "Benchmark", exact: true }).selectOption("another");
  await page.getByLabel("Download directory", { exact: true }).fill("/tmp/another-draft");
  const response = page.waitForResponse((r) => r.url().endsWith("/fixture/prepare"));
  releaseSubmit.resolve();
  await (await response).finished();
  await page.getByText("Preparation started:", { exact: false }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert.equal(
    await page.getByLabel("Download directory", { exact: true }).inputValue(),
    "/tmp/another-draft",
  );
  assert.equal((requests[0] as { directory: string }).directory, "/tmp/submitted-draft");
  checks.push(
    "Duplicate submits are suppressed; a late accepted Run cannot attach to another benchmark or replace its draft",
  );

  await go("family=fixture&preparation=running-cancel");
  await page.getByRole("heading", { name: "Preparing resources", exact: true }).waitFor();
  holdCancel = true;
  await page.getByRole("button", { name: "Cancel preparation", exact: true }).click();
  await cancelled.promise;
  assert(await page.getByRole("button", { name: "Cancelling…", exact: true }).isDisabled());
  await page.getByRole("combobox", { name: "Benchmark", exact: true }).selectOption("another");
  const cancelledResponse = page.waitForResponse((r) => r.url().endsWith("/running-cancel/cancel"));
  releaseCancel.resolve();
  await (await cancelledResponse).finished();
  assert.equal(new URL(page.url()).searchParams.get("family"), "another");
  assert.equal(new URL(page.url()).searchParams.get("preparation"), null);
  assert.equal(cancellations, 1);
  checks.push(
    "Only a verified running preparation can be cancelled; pending cancellation stays attached to its original record",
  );

  await go("family=fixture&preparation=cleanup-record");
  await page.getByText("Cleanup is not confirmed.", { exact: false }).waitFor();
  assert(
    await page.getByRole("button", { name: "Continue preparation", exact: true }).isDisabled(),
  );
  assert.equal(
    await page.getByRole("button", { name: "Cancel preparation", exact: true }).count(),
    0,
  );
  cleanupDone = true;
  await page.getByRole("button", { name: "Refresh preparation", exact: true }).click();
  await page
    .getByText("Cleanup is not confirmed.", { exact: false })
    .waitFor({ state: "detached" });
  assert(await page.getByRole("button", { name: "Continue preparation", exact: true }).isEnabled());
  checks.push(
    "Terminal execution cannot continue preparation until cleanup is confirmed; a fresh status restores the action",
  );

  await go("family=unknown");
  await page.getByRole("alert").filter({ hasText: "Unknown benchmark" }).waitFor();
  assert.equal(await page.locator("form").count(), 0);
  assert.equal(submissions, 1);
  assert.equal(cancellations, 1);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(errors, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        result: "passed",
        checks,
        scope: "Explicit API/Run fixtures only",
        submissions,
        cancellations,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} finally {
  releaseSubmit.resolve();
  releaseCancel.resolve();
  await context.close();
  await browser.close();
  await server.close();
}
