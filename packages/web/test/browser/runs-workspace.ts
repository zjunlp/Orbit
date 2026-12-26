// Chromium with synthetic Run, folder and evaluation data. No daemon or task execution.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type BenchJobList, BenchJobSummaryList, type Run } from "@zjunlp/orbit/contracts";
import { chromium, type Request, type Route } from "playwright-core";
import { createServer } from "vite";
import { conversationJob, conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-runs-ui-"));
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
const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
const errors: string[] = [];
page.setDefaultTimeout(7000);
page.on("pageerror", (e) => errors.push(e.message));
// React catches lazy import errors, so pageerror alone misses the failed asset.
const failedAssets = new Set<string>();
function recordAssetFailure(request: Request, reason: string) {
  if (["script", "stylesheet"].includes(request.resourceType()))
    failedAssets.add(`${basename(new URL(request.url()).pathname)}: ${reason}`);
}
page.on("requestfailed", (request) =>
  recordAssetFailure(request, request.failure()?.errorText ?? "network failure"),
);
page.on("response", (response) => {
  if (response.status() >= 400) recordAssetFailure(response.request(), `HTTP ${response.status()}`);
});
const confirmations: string[] = [];
page.on("dialog", (dialog) => {
  confirmations.push(dialog.message());
  void dialog.accept();
});
await page.addInitScript(installRunStream);
const send = sendRunEvent.bind(null, page);
const { job } = conversationJob();
job.spec.name = "Patch validation";
job.spec.benchmark = "swe-bench";
const data = [
  ["step-11", "Patch sampling", "running"],
  ["step-10", "Review patches", "queued"],
  ["solve-many-turns", "Collect results", "succeeded"],
  ["solve-single-turn", "Recheck results", "failed"],
  ["trial-1", "Sweep A", "succeeded"],
  ["trial-2", "Sweep B", "failed"],
  ["setup-3", "Prepare training environment", "starting"],
  ["setup-2", "Download weights", "cancelled"],
  ["setup-1", "Reset staging environment", "lost"],
  ["task-3", "Replica calibration", "failed"],
  ["task-2", "Build training index", "succeeded"],
  ["task-1", "Evaluate environment", "succeeded"],
] as const;
let runs: Run[] = data.map(([id, name, state], i) => {
  const base = conversationRun(id);
  const done = !["running", "queued", "starting"].includes(state);
  const created = Date.now() - (i + 1) * 900000;
  return {
    ...base,
    id,
    state,
    folder: i < 4 ? "validation" : "",
    note: "",
    cleanup: done ? "done" : "pending",
    createdAt: new Date(created).toISOString(),
    startedAt: ["queued", "starting"].includes(state)
      ? null
      : new Date(created + 5000).toISOString(),
    endedAt: done ? new Date(created + 350000).toISOString() : null,
    reason: state === "queued" ? "Waiting for GPU capacity" : null,
    spec: {
      ...base.spec,
      name,
      group: id.startsWith("solve-")
        ? `bench-${job.id}`
        : id.startsWith("trial-")
          ? "Policy sweep"
          : undefined,
      resources: { ...base.spec.resources, gpus: i % 2, cpus: 12, memGB: 32 },
      params: { seed: String(i + 1) },
    },
  };
});
const failedReads = new Set<string>();
let listReads = 0;
let jobReads = 0;
let failOlderRuns = false;
const olderRuns = Promise.withResolvers<void>();
let manyTrials = false;
let history: BenchJobList["jobs"] | undefined;
let olderReads = 0;
const olderGate = Promise.withResolvers<void>();
let trialReads = 0;
let pendingTrials = 0;
let trialScore = 0;
let holdTrials = false;
const trialGate = Promise.withResolvers<void>();
const pollJobs = async () => {
  const read = page.waitForResponse("**/api/v1/bench/jobs?view=summary");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await (await read).finished();
};
const cancelGate = Promise.withResolvers<void>();
const cancels: string[] = [];
const moveGate = Promise.withResolvers<void>();
const leftovers = [
  `/archive spaces/评测/<demo>/${"long-name-".repeat(18)}/runs/trial-1`,
  "orbit-checkpoint:trial-1-final",
];
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
  if (route.request().method() === "POST") {
    if (path === "/folders/move") {
      const { ids, folder } = route.request().postDataJSON();
      if (folder === "two-draft") {
        assert.deepEqual(ids, ["step-11"]);
        return route.fulfill({ status: 503, json: { error: "Synthetic move unavailable" } });
      }
      assert.deepEqual({ ids, folder }, { ids: ["trial-1"], folder: "one" });
      await moveGate.promise;
      return route.fulfill({ json: { runs: ids, jobs: [] } });
    }
    const cancelling = runs.find((r) => path === `/runs/${r.id}/cancel`);
    if (cancelling) {
      cancels.push(cancelling.id);
      await cancelGate.promise;
      if (cancelling.id === "step-10" && cancels.filter((id) => id === "step-10").length === 1)
        return route.fulfill({ status: 503, json: { error: "Synthetic cancel unavailable" } });
      cancelling.stopRequested = "cancel";
      return route.fulfill({ json: cancelling });
    }
    if (path === "/runs/delete") {
      const { ids } = route.request().postDataJSON();
      assert.deepEqual(ids, ["trial-1"]);
      runs = runs.filter((r) => !ids.includes(r.id));
      return route.fulfill({ json: { deleted: ids, leftovers } });
    }
  }
  if (route.request().method() === "GET") {
    if (path === "/bench/jobs") {
      assert.equal(new URL(route.request().url()).searchParams.get("view"), "summary");
      jobReads++;
    }
    if (failedReads.has(path))
      return route.fulfill({ status: 503, json: { error: `Synthetic read failed for ${path}` } });
    if (path === "/health") return route.fulfill({ json: { ok: true } });
    if (path.startsWith("/runs/focus-")) {
      if (path.endsWith("/logs"))
        return route.fulfill({ json: { text: "", offset: 0, next: 0, size: 0, eof: true } });
      if (path.endsWith("/events")) return route.fulfill({ json: { events: [] } });
      if (path.endsWith("/metrics"))
        return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
    }
    if (path === "/folders")
      return route.fulfill({
        json: { folders: [{ path: "validation", runs: 4, active: 2, jobs: 1, sizeBytes: 0 }] },
      });
    if (path === "/runs") {
      listReads++;
      const params = new URL(route.request().url()).searchParams;
      const before = params.get("before");
      const start = before ? runs.findIndex((r) => r.id === JSON.parse(before).id) + 1 : 0;
      if (before && failOlderRuns) {
        await olderRuns.promise;
        return route.fulfill({ status: 503, json: { error: "Synthetic older page failed" } });
      }
      const rows = runs.slice(start, start + Number(params.get("limit") ?? 1000));
      const last = rows.at(-1);
      const next =
        last && start + rows.length < runs.length
          ? { id: last.id, createdAt: last.createdAt }
          : null;
      return route.fulfill({ json: { runs: rows, next } });
    }
    if (path === "/bench/jobs" && history) {
      const params = new URL(route.request().url()).searchParams;
      const last = history[199];
      assert(last);
      const next = { id: last.id, createdAt: last.createdAt };
      const before = params.get("before");
      if (before) {
        assert.deepEqual(JSON.parse(before), next);
        olderReads++;
        await olderGate.promise;
      }
      return route.fulfill({
        json: BenchJobSummaryList.parse(
          before ? { jobs: history.slice(200), next: null } : { jobs: history.slice(0, 200), next },
        ),
      });
    }
    if (path === "/bench/jobs")
      return route.fulfill({
        json: {
          jobs: [
            {
              ...job,
              summary: [
                {
                  method: "reference",
                  trials: 2,
                  valid: 2 - pendingTrials,
                  pending: pendingTrials,
                  unknown: 0,
                  invalid: 0,
                  metrics: {},
                },
              ],
            },
          ],
        },
      });
    if (path === `/bench/jobs/${job.id}`) {
      trialReads++;
      const detail = conversationJob();
      const first = detail.trials[0];
      assert(first?.outcome);
      first.outcome.score = trialScore;
      if (pendingTrials) {
        if (!runs.some((r) => r.id === first.verifyRunId)) first.verifyRunId = null;
        first.state = first.verifyRunId ? "verifying" : "solving";
        first.outcome = null;
      }
      if (manyTrials)
        detail.trials = runs.map((run, i) => ({
          ...first,
          id: `trial-${i}`,
          task: `test-${i}`,
          solveRunId: run.id,
          verifyRunId: null,
        }));
      if (holdTrials) await trialGate.promise;
      return route.fulfill({ json: detail });
    }
  }
  errors.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected request" } });
});
console.log(output);
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  await page.getByRole("link", { name: "Patch validation" }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1280, 1440, 1680, 1040]) {
    await page.setViewportSize({ width, height: 850 });
    await page.screenshot({ path: join(output, `runs-${width}.png`) });
    assert(
      await page
        .locator(".runs-table td:has(.run-resources):visible")
        .evaluateAll((cells) => cells.every((cell) => cell.scrollWidth <= cell.clientWidth + 1)),
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert(
      await page
        .locator(".runs-table tbody tr")
        .first()
        .evaluate((row) => row.clientHeight < 65),
    );
    assert(
      await page
        .getByText("Policy sweep", { exact: true })
        .evaluate((name) => name.clientWidth >= name.scrollWidth - 1),
    );
  }
  await page.setViewportSize({ width: 1440, height: 850 });
  const states = page.locator(".runs-controls .filters");
  const search = page.getByRole("searchbox", { name: "Search runs" });
  await page.getByRole("button", { name: "Standalone", exact: true }).click();
  await states.getByRole("button", { name: /All 10/ }).waitFor();
  await states.getByRole("button", { name: "Running 1" }).click();
  await page.getByRole("button", { name: "Evaluations", exact: true }).click();
  await states.getByRole("button", { name: "Running 0", pressed: true }).waitFor();
  await page.getByRole("button", { name: "Reset filters" }).click();
  await search.fill("Patch validation");
  await states.getByRole("button", { name: "All 2" }).waitFor();
  await search.clear();
  await page.getByText("Policy sweep", { exact: true }).click();
  await page.getByRole("link", { name: "Sweep A" }).focus();
  await page.keyboard.press("x");
  assert(await page.getByLabel("Select Sweep A").isChecked());
  assert(
    await page
      .getByLabel("Select group Policy sweep")
      .evaluate((input: HTMLInputElement) => input.indeterminate),
  );
  await search.fill("Patch sampling");
  await page
    .locator(".selbar")
    .getByText(/1 hidden/)
    .waitFor();
  const move = page.getByRole("button", { name: "Move to folder", exact: true });
  const folder = page.getByLabel(/Folder path, e.g./);
  await move.click();
  assert(await folder.evaluate((el) => document.activeElement === el && !!el.closest(":modal")));
  await folder.fill("one");
  await folder.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert(await folder.isEditable(), "Choosing an IME candidate must not move runs");
  const moving = page.waitForRequest("**/folders/move");
  await folder.press("Enter");
  await moving;
  await page.getByRole("button", { name: "Close", exact: true }).waitFor();
  await page.keyboard.press("Control+k");
  assert.equal(await page.locator("dialog[open]").count(), 1);
  await page.keyboard.press("Escape");
  await folder.waitFor({ state: "hidden" });
  assert(await move.evaluate((el) => document.activeElement === el));
  await page.getByRole("button", { name: "Clear run selection" }).click();
  await page.locator(".selbar").waitFor({ state: "hidden" });
  await page.getByLabel("Select Patch sampling").check();
  await move.click();
  await folder.fill("two-draft");
  const reloaded = page.waitForResponse("**/folders");
  moveGate.resolve();
  await page.getByText("Moved 1 run to one").waitFor();
  await (await reloaded).finished();
  assert.equal(await folder.inputValue(), "two-draft");
  assert(await page.getByLabel("Select Patch sampling").isChecked());
  await folder.press("Enter");
  await page
    .getByRole("dialog")
    .getByRole("alert")
    .getByText("Synthetic move unavailable")
    .waitFor();
  assert.equal(await folder.inputValue(), "two-draft");
  await folder.fill("new-folder");
  await page.getByRole("dialog").getByRole("alert").waitFor({ state: "hidden" });
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Clear run selection" }).click();

  await search.clear();
  job.state = "running";
  job.reportDue = { reason: "rescore" };
  pendingTrials = 1;
  await pollJobs();
  await page.locator('.job-row [title="1/2 trials done"]').waitFor();
  await states.getByRole("button", { name: /Failed/ }).click();
  const trials = page.locator(".trial-row");
  await trials.first().waitFor();
  assert.equal(await trials.count(), 2);
  await trials.first().locator('[title="solve: succeeded"]').waitFor();
  await trials.first().locator('[title="verify: not started"]').waitFor();
  await trials.last().locator('[title="verify: run unavailable"]').waitFor();
  await trials.last().locator('[title="solve: failed"]').waitFor();
  await page.getByText("Showing all 2 trials · 1 matching run").waitFor();
  const beforePoll = trialReads;
  await states.getByRole("button", { name: /Succeeded/ }).click();
  await states.getByRole("button", { name: /Failed/ }).click();
  await pollJobs();
  assert.equal(trialReads, beforePoll);

  // The new verifier is hidden by the Succeeded filter. The job summary stays unchanged.
  const verify = conversationRun("verify-many-turns");
  verify.spec.group = `bench-${job.id}`;
  verify.createdAt = new Date().toISOString();
  verify.state = "running";
  runs.unshift(verify);
  await send("run", verify);
  await states.getByRole("button", { name: "Running 2" }).waitFor();
  await pollJobs();
  await trials.first().locator('[title="verify: running"]').waitFor();
  assert.equal(trialReads, beforePoll + 1);

  // The trial finishes while the selected Run and the job state stay unchanged.
  pendingTrials = 0;
  trialScore = 0.75;
  await pollJobs();
  await trials.first().getByText("0.75", { exact: true }).waitFor();
  assert.equal(trialReads, beforePoll + 2);

  // An explicit refresh also refreshes trials. An unchanged reportDue object must not restart it.
  holdTrials = true;
  trialScore = 0.85;
  const requested = page.waitForRequest(`**/api/v1/bench/jobs/${job.id}`);
  await page.getByRole("button", { name: "Refresh runs" }).click();
  await requested;
  await pollJobs();
  holdTrials = false;
  trialGate.resolve();
  await trials.first().getByText("0.85", { exact: true }).waitFor();
  assert.equal(trialReads, beforePoll + 3);
  failedReads.add(`/bench/jobs/${job.id}`);
  await page.getByRole("button", { name: "Refresh runs" }).click();
  await page.getByText(/Showing the last loaded trials/).waitFor();
  assert.equal(await trials.count(), 2);
  failedReads.clear();
  await page.getByRole("button", { name: "Retry trials" }).click();
  await page.getByText(/Showing the last loaded trials/).waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Reset filters" }).click();

  runs.shift();
  await page.reload();
  await page.getByLabel("Select Patch sampling").waitFor();
  await page.mouse.move(1, 1);
  await page.keyboard.press("j");
  const cursor = page.locator("tr.cursor").getByLabel("Select Review patches");
  await cursor.waitFor();
  const first = runs[0];
  assert(first);
  const inserted = {
    ...first,
    id: "new",
    createdAt: new Date().toISOString(),
    spec: { ...first.spec, name: "New arrival" },
  };
  await send("run", inserted);
  await page.getByLabel("Select New arrival").waitFor();
  await cursor.waitFor();
  await page.keyboard.press("x");
  assert(await cursor.isChecked());
  await page.getByLabel("Select New arrival").check();
  await send("deleted", { ids: ["new"] });
  await page.locator(".selbar").getByText("1 selected").waitFor();
  assert.equal(new URL(page.url()).hash, "#sel=step-10&open=Policy+sweep");
  await page.reload();
  await page.locator(".selbar").getByText("1 selected").waitFor();
  assert(await page.getByLabel("Select Review patches").isChecked());
  // Load all three lists before testing how a failed refresh preserves their data.
  await page.getByRole("button", { name: "Folders", exact: true }).waitFor();
  await page.getByRole("link", { name: "Patch validation", exact: true }).waitFor();

  await send("error");
  await page.getByText(/Live updates disconnected/).waitFor();
  failedReads.add("/runs");
  failedReads.add("/folders");
  failedReads.add("/bench/jobs");
  await page.getByRole("button", { name: "Refresh runs" }).click();
  for (const label of ["runs", "folders", "evaluations"]) {
    const status = page.getByRole("region", { name: `${label} read status` });
    await status.getByText(`Showing the last loaded ${label}.`, { exact: false }).waitFor();
    assert(await status.locator("time").getAttribute("datetime"));
    assert(await status.getByRole("button", { name: `Retry ${label}` }).isEnabled());
  }
  await page.getByRole("link", { name: "Patch validation" }).waitFor();
  failedReads.clear();
  await page.getByRole("button", { name: "Retry runs" }).click();
  await page
    .getByText(/Synthetic read failed/)
    .first()
    .waitFor({ state: "hidden" });

  await page.getByLabel("Select Patch sampling").check();
  await search.fill("Patch sampling");
  await page.getByRole("button", { name: "Cancel 2 active" }).click();
  assert.match(confirmations.at(-1) ?? "", /Includes 1 run hidden by your filters/);
  await search.clear();
  const pending = page.getByRole("button", { name: "Cancelling…" });
  await pending.waitFor();
  assert(await pending.isDisabled());
  const beforeRefresh = listReads;
  first.note = "Refreshed while cancelling";
  await page.getByRole("button", { name: "Refresh runs" }).click();
  await page.getByTitle(first.note).waitFor();
  assert.equal(listReads, beforeRefresh + 1);
  cancelGate.resolve();
  await page.getByText(/step-10: Synthetic cancel unavailable/).waitFor();
  assert.equal(listReads, beforeRefresh + 2);
  assert.deepEqual(cancels.toSorted(), ["step-10", "step-11"]);
  await page.getByRole("button", { name: "Cancel 1 active" }).click();
  await page.locator(".selbar .cancel-error").waitFor({ state: "hidden" });
  await pending.waitFor({ state: "hidden" });
  assert.equal(cancels.length, 3);
  assert.equal(cancels.at(-1), "step-10");
  assert.equal(listReads, beforeRefresh + 2);
  assert.equal(await page.getByText("Cancel requested", { exact: true }).count(), 2);
  // The explicitly expanded group survived both reloads.
  await page.getByLabel("Select Sweep A").waitFor();
  await page.getByLabel("Select Sweep A").check();
  await page.getByRole("button", { name: "Delete 1 run (2 skipped)" }).click();
  const dialog = page.getByRole("dialog");
  assert(await dialog.getByLabel(/To confirm/).evaluate((el) => document.activeElement === el));
  const confirmation = dialog.getByLabel(/To confirm/);
  await confirmation.fill("trial-1");
  await confirmation.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await confirmation.dispatchEvent("keydown", { key: "Enter", keyCode: 229 });
  assert(await confirmation.isEditable(), "Choosing an IME candidate must not delete runs");
  await confirmation.press("Enter");
  await page.getByLabel("Select Sweep A").waitFor({ state: "hidden" });
  const notice = page.getByRole("dialog", { name: "Cleanup incomplete" });
  await notice.getByText("Deleted 1 run", { exact: true }).waitFor();
  const list = notice.getByRole("textbox", { name: "2 remaining items" });
  assert.equal(await list.inputValue(), leftovers.join("\n"));
  await page.setViewportSize({ width: 320, height: 568 });
  await page.screenshot({ path: join(output, "runs-cleanup.png") });
  assert(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.setViewportSize({ width: 568, height: 300 });
  assert(await notice.evaluate((el) => el.getBoundingClientRect().height <= innerHeight));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  });
  const copy = notice.getByRole("button", { name: "Copy list" });
  await copy.click();
  await notice.getByText(/Copy the selected text manually/).waitFor();
  assert(
    await list.evaluate(
      (el: HTMLTextAreaElement) =>
        document.activeElement === el &&
        el.selectionStart === 0 &&
        el.selectionEnd === el.value.length,
    ),
  );
  const copied: string[] = [];
  await page.exposeFunction("copyItems", (value: string) => copied.push(value));
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: Reflect.get(window, "copyItems") },
    });
  });
  await copy.click();
  await notice.getByText("List copied").waitFor();
  assert.deepEqual(copied, [leftovers.join("\n")]);
  await page.keyboard.press("Control+k");
  assert.equal(await dialog.count(), 1);
  await page.keyboard.press("Escape");
  await notice.waitFor({ state: "hidden" });
  await page.evaluate(() => Reflect.deleteProperty(navigator, "clipboard"));
  await page.locator(".selbar").getByText("2 selected").waitFor();
  assert(await page.getByLabel("Select Review patches").isChecked());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, "runs-mobile-offline.png") });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert(await page.locator(".selbar").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  assert(await states.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.getByRole("button", { name: "Clear run selection" }).click();
  await send("open");
  await page.getByText(/Live updates disconnected/).waitFor({ state: "hidden" });
  runs = Array.from({ length: 240 }, (_, i) => {
    const run = conversationRun(`large-${String(i).padStart(3, "0")}-${"x".repeat(62)}`);
    run.spec.group = "Large sweep";
    return run;
  });
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  await page.getByLabel("Select group Large sweep").check();
  await page.getByText("Select up to 40 runs to compare").waitFor();
  assert(new URL(page.url()).hash.length > 16384);
  await page.reload();
  await page
    .locator(".selbar")
    .getByText(/240 selected/)
    .waitFor();
  await page.locator("h1").click();
  await page.keyboard.press("c");
  assert.equal(new URL(page.url()).pathname, "/runs");
  assert.equal(await page.locator(".selbar").getByRole("link").count(), 0);
  await search.fill("large-000-");
  await page
    .locator(".selbar")
    .getByText(/239 hidden/)
    .waitFor();
  await page.getByRole("button", { name: "Delete 240 runs", exact: true }).click();
  await dialog.getByText("Includes 239 runs hidden by your filters.").waitFor();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Keep visible only" }).click();
  await page.locator(".selbar").getByText("1 selected").waitFor();
  assert.equal(new URL(page.url()).hash, `#sel=${runs[0]?.id}`);
  failedReads.add("/runs");
  await page.goto(`http://127.0.0.1:${address.port}/compare`);
  const retry = page.getByRole("button", { name: "Retry runs" });
  await retry.waitFor();
  assert.equal(await page.getByText("Nothing to compare yet").count(), 0);
  failedReads.clear();
  await retry.click();
  await page.getByText("Large sweep", { exact: true }).waitFor();

  // No tags on these retained Runs. Only the second job page identifies their owner.
  const old = conversationJob().job;
  old.spec.name = "Retained validation";
  history = Array.from({ length: 200 }, (_, i) => ({
    ...old,
    id: `recent-${i}`,
    createdAt: "2026-11-18T00:00:00Z",
    spec: { ...old.spec, name: `New validation ${i}` },
    summary: [],
  }));
  history.push({ ...old, summary: [] });
  runs = history.map((item) => {
    const run = conversationRun(item.id === old.id ? "solve-single-turn" : `run-${item.id}`);
    run.state = "failed";
    run.spec.group = `bench-${item.id}`;
    return run;
  });
  const other = conversationRun("solve-many-turns");
  other.spec.group = `bench-${old.id}`;
  runs.push(other);
  await page.setViewportSize({ width: 1440, height: 850 });
  await page.goto(
    `http://127.0.0.1:${address.port}/runs?q=Retained%20validation#sel=solve-single-turn`,
  );
  await page.getByText(/Loading evaluations/).waitFor();
  assert.equal(await page.getByText("No runs match these filters").count(), 0);
  assert.equal(await page.getByRole("button", { name: /^Delete/ }).count(), 0);
  olderGate.resolve();
  const oldJob = page.getByRole("link", { name: "Retained validation" });
  await oldJob.waitFor();
  await page.getByRole("button", { name: "Clear run selection" }).click();
  await search.clear();
  assert.equal(olderReads, 1);
  const previousTrials = trialReads;
  await page.getByRole("button", { name: "Evaluations", exact: true }).click();
  await states.getByRole("button", { name: "Failed 201" }).click();
  await pollJobs();
  assert.equal(olderReads, 1);
  assert.equal(trialReads, previousTrials);
  const pages = page.getByRole("navigation", { name: "Run pages" });
  await pages.getByText("1–50 of 201 rows").waitFor();
  assert.equal(await page.locator(".job-row").count(), 50);
  await pages.getByRole("combobox").selectOption("5");
  await pages.getByText("201–201 of 201 rows").waitFor();
  assert.equal(await page.locator(".job-row").count(), 1);
  await search.fill("Retained validation");
  assert.equal(new URL(page.url()).searchParams.get("page"), null);
  await states.getByRole("button", { name: "All 2" }).waitFor();
  await page.getByLabel("Select evaluation Retained validation").check();
  await page.getByText(/Runs of a bench job are deleted with the whole job/).waitFor();
  const selection = page.locator(".selbar");
  assert.equal(await selection.getByRole("button", { name: /^Delete/ }).count(), 0);
  await states.getByRole("button", { name: "All 2" }).click();
  await page.getByLabel("Select evaluation Retained validation").check();
  const deleteJob = selection.getByRole("button", { name: "Delete job", exact: true });
  await deleteJob.waitFor();
  assert(await deleteJob.isEnabled());
  assert.equal(await selection.getByRole("button", { name: /^Delete \d/ }).count(), 0);
  await states.getByRole("button", { name: "Failed 1" }).click();
  await deleteJob.click();
  await dialog.getByText("Includes 1 run hidden by your filters.").waitFor();
  const jobIds = ["solve-many-turns", "solve-single-turn"];
  const jobPreview = dialog.getByLabel("Run IDs to delete (2)");
  assert.deepEqual((await jobPreview.inputValue()).split("\n").sort(), jobIds);
  const jobConfirm = dialog.getByRole("button", { name: "Delete this job" });
  await dialog.getByLabel(/To confirm/).fill(old.id);
  const rechecked = conversationRun("rescore-verifier");
  rechecked.spec.group = other.spec.group;
  await send("run", rechecked);
  await dialog.getByRole("alert").filter({ hasText: "selected Runs changed" }).waitFor();
  assert(await jobConfirm.isDisabled());
  await dialog.getByLabel(/To confirm/).press("Enter");
  assert.deepEqual((await jobPreview.inputValue()).split("\n").sort(), jobIds);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await send("deleted", { ids: [rechecked.id] });

  // A change after confirmation may reach the daemon before it reaches this tab.
  const jobPath = `**/api/v1/bench/jobs/${old.id}/delete`;
  await page.route(
    jobPath,
    (route) =>
      route.fulfill({
        status: 409,
        json: { error: "Job changed since confirmation. Refresh and review it before deleting." },
      }),
    { times: 1 },
  );
  await deleteJob.click();
  await dialog.getByLabel(/To confirm/).fill(old.id);
  const jobRequest = page.waitForRequest(jobPath);
  await jobConfirm.click();
  const request = await jobRequest;
  assert.equal(request.method(), "POST");
  assert.deepEqual(request.postDataJSON().expectedRuns.sort(), jobIds);
  await dialog.getByRole("alert").filter({ hasText: "changed since confirmation" }).waitFor();
  assert(await jobConfirm.isDisabled());
  assert.equal(await selection.locator("b").textContent(), "2");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await states.getByRole("button", { name: "All 2" }).click();
  await send("run", { ...other, state: "running", cleanup: "pending" });
  await selection.getByRole("button", { name: "Cancel 1 active" }).waitFor();
  assert(await deleteJob.isDisabled());
  assert.equal(olderReads, 1);

  // One exact match should not require identifying its Trial in a large evaluation.
  history = undefined;
  manyTrials = true;
  runs = Array.from({ length: 350 }, (_, i) => {
    const run = conversationRun(`solve-${i}`);
    run.spec.group = `bench-${job.id}`;
    return run;
  });
  const beforeExact = trialReads;
  await page.goto(`http://127.0.0.1:${address.port}/runs?q=solve-349`);
  await page.locator('a[href="/runs/solve-349"]').waitFor();
  await pollJobs();
  assert.equal(await trials.count(), 0);
  assert.equal(trialReads, beforeExact);
  await search.fill("solve-3");
  await page.locator('a[href="/runs/solve-3"]').waitFor();
  assert.equal(await page.locator(".run-entry-link").first().getAttribute("href"), "/runs/solve-3");
  assert.equal(await page.locator(".run-entry-link").count(), 50);
  assert.equal(trialReads, beforeExact);
  await search.fill("Patch validation");
  await page.getByText("1–50 of 350 trials").waitFor();
  assert.equal(await trials.count(), 50);
  await page.getByRole("combobox", { name: "Trial page" }).selectOption("7");
  await trials.last().getByText("test-349").waitFor();

  const flatStart = jobReads;
  await page.goto(`http://127.0.0.1:${address.port}/runs?flat=1`);
  await page.getByRole("button", { name: "Refresh runs" }).waitFor();
  const foldersRead = page.waitForResponse("**/api/v1/folders");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await (await foldersRead).finished();
  const fresh = page.waitForResponse("**/api/v1/runs?limit=1000");
  await page.getByRole("button", { name: "Refresh runs" }).click();
  await (await fresh).finished();
  assert.equal(jobReads, flatStart);
  await page.getByRole("button", { name: "Grouped", exact: true }).click();
  await page.locator(".job-row").waitFor();
  assert.equal(jobReads, flatStart + 1);
  await page.getByRole("button", { name: "Flat", exact: true }).click();
  failedReads.add("/bench/jobs");
  await page.locator(".runs-table input.check").first().check();
  const retryOwner = page.getByRole("button", { name: "Retry evaluations" });
  await retryOwner.waitFor();
  assert.equal(await selection.getByRole("button", { name: /^Delete/ }).count(), 0);
  failedReads.clear();
  await retryOwner.click();
  await selection.getByText(/Runs of a bench job are deleted with the whole job/).waitFor();
  assert.equal(await selection.getByRole("button", { name: /^Delete/ }).count(), 0);
  assert.equal(jobReads, flatStart + 3);
  await selection.getByRole("button", { name: "Clear run selection" }).click();
  await search.fill("Patch validation");
  await page.locator(".run-entry-link").first().waitFor();
  assert.equal(jobReads, flatStart + 4);
  await search.clear();
  const filtered = page.waitForResponse("**/api/v1/bench/jobs?view=summary");
  await page.getByRole("button", { name: "Evaluations", exact: true }).click();
  await (await filtered).finished();
  assert.equal(jobReads, flatStart + 5);

  // Manual recovery must index the new list, even if the old list had no evaluation groups.
  const arriving = runs[0];
  assert(arriving);
  runs = [conversationRun("standalone")];
  await page.goto(`http://127.0.0.1:${address.port}/runs?q=Patch%20validation`);
  await page.getByText("No runs match these filters").waitFor();
  await send("error");
  const priorReads = jobReads;
  runs.push(arriving);
  await page.getByRole("button", { name: "Refresh runs" }).click();
  await page.getByRole("link", { name: "Patch validation", exact: true }).waitFor();
  assert.equal(jobReads, priorReads + 1);

  runs = Array.from({ length: 2001 }, (_, i) => {
    const run = conversationRun(`history-${String(2000 - i).padStart(4, "0")}`);
    run.spec.name = run.id;
    if (i === 0 || i === 2000)
      Object.assign(run, { state: "running", cleanup: "pending", exitCode: null, endedAt: null });
    return run;
  });
  failOlderRuns = true;
  const hash = "#sel=history-2000,history-0000";
  await page.goto(`http://127.0.0.1:${address.port}/runs?flat=1${hash}`);
  await page.getByText(/Loading older runs/).waitFor();
  assert.equal(await page.locator(".run-entry-link").count(), 50);
  assert(await page.getByLabel("Select history-2000").isDisabled());
  olderRuns.resolve();
  await page.getByText(/Run history is incomplete/).waitFor();
  assert.equal(new URL(page.url()).hash, hash);
  assert.equal(await page.locator(".run-entry-link").count(), 50);
  assert.equal(await page.getByRole("button", { name: /^Cancel \d|^Delete \d/ }).count(), 0);
  failOlderRuns = false;
  await page.getByRole("button", { name: "Retry runs" }).click();
  await pages.getByText("1–50 of 2001 rows").waitFor();
  await selection.getByText(/1 on other pages/).waitFor();
  const firstRun = runs[0];
  assert(firstRun);
  const renders = await page.evaluate(async (run) => {
    const link = document.querySelector(`a[href="/runs/${run.id}"]`);
    if (!link) throw new Error("Missing visible Run");
    let changes = 0;
    const observer = new MutationObserver(() => changes++);
    observer.observe(link, { subtree: true, childList: true, characterData: true });
    for (let i = 0; i < 40; i++) {
      const data = JSON.stringify({ ...run, spec: { ...run.spec, name: `Batch update ${i}` } });
      window.dispatchEvent(new CustomEvent("fixture-stream", { detail: { type: "run", data } }));
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    observer.disconnect();
    return { changes, final: link.textContent };
  }, firstRun);
  assert.deepEqual(renders, { changes: 1, final: "Batch update 39" });
  assert.equal(new URL(page.url()).hash, hash);
  assert(await page.getByLabel("Select Batch update 39").isChecked());
  await pages.getByRole("combobox").selectOption("41");
  await page.locator('a[href="/runs/history-0000"]').waitFor();
  assert(await page.getByLabel("Select history-0000").isChecked());
  await selection.getByRole("button", { name: "Cancel 2 active" }).click();
  assert.match(confirmations.at(-1) ?? "", /Includes 1 run on other pages/);
  await selection.getByRole("button", { name: "Clear run selection" }).click();
  await page.locator("h1").click();
  await page.keyboard.press("ArrowUp");
  await page.locator("tr.cursor").getByText("history-0001").first().waitFor();
  assert.equal(new URL(page.url()).searchParams.get("page"), "40");
  await page.keyboard.press("x");
  await pages.getByRole("button", { name: "Previous" }).click();
  await page.getByLabel("Select history-0100").check();
  await selection.getByRole("button", { name: "Delete 2 runs", exact: true }).click();
  await dialog.getByText("Includes 1 run on other pages.").waitFor();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await selection.getByRole("button", { name: "Keep visible only" }).click();
  assert.equal(new URL(page.url()).hash, "#sel=history-0100");
  await page.setViewportSize({ width: 320, height: 850 });
  assert(await pages.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));

  // Review every affected ID, including those outside the current filter.
  runs = runs.map(({ id, spec }) => ({ ...conversationRun(id), spec }));
  const ids = runs.map((run) => run.id);
  await page.setViewportSize({ width: 320, height: 320 });
  await page.goto(
    `http://127.0.0.1:${address.port}/runs?flat=1&q=history-2000#sel=${ids.join(",")}`,
  );
  await selection.getByRole("button", { name: "Delete 2001 runs" }).click();
  await dialog.getByText("Includes 2000 runs hidden by your filters.").waitFor();
  const preview = dialog.getByRole("textbox", { name: "Run IDs to delete (2001)" });
  assert.equal(await preview.inputValue(), ids.join("\n"));
  await page.evaluate(() => document.fonts.ready);
  assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await preview.scrollIntoViewIfNeeded();
  const dialogTop = await dialog.evaluate((el) => el.scrollTop);
  await preview.press("Control+End");
  await page.waitForFunction(() => {
    const el = document.getElementById("delete-run-ids");
    if (!(el instanceof HTMLTextAreaElement) || document.activeElement !== el) return false;
    // The last line is fully visible once only bottom padding remains below the viewport.
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
    return el.scrollTop > 0 && remaining <= Number.parseFloat(getComputedStyle(el).paddingBottom);
  });
  assert.equal(await dialog.evaluate((el) => el.scrollTop), dialogTop);
  await preview.press("Control+Home");
  assert(await preview.evaluate((el) => el === document.activeElement && el.scrollTop === 0));
  assert.equal(await dialog.evaluate((el) => el.scrollTop), dialogTop);
  await preview.press("Control+a");
  assert(
    await preview.evaluate(
      (el: HTMLTextAreaElement) => el.selectionStart === 0 && el.selectionEnd === el.value.length,
    ),
  );
  await page.keyboard.press("Tab");
  assert(await dialog.getByLabel(/To confirm/).evaluate((el) => document.activeElement === el));
  await page.keyboard.press("Escape");
  await selection.getByRole("button", { name: "Clear run selection" }).click();
  await search.clear();

  // Complete two requests in reverse order, with both results still awaiting review.
  await page.setViewportSize({ width: 1280, height: 850 });
  const startDelete = async (id: string) => {
    const request = Promise.withResolvers<Route>();
    await page.route("**/api/v1/runs/delete", request.resolve, { times: 1 });
    await page.getByLabel(`Select ${id}`).check();
    await selection.getByRole("button", { name: "Delete 1 run" }).click();
    await dialog.getByLabel(/To confirm/).fill(id);
    await dialog.getByRole("button", { name: "Delete 1 run" }).click();
    const route = await request.promise;
    assert.deepEqual(route.request().postDataJSON().ids, [id]);
    await dialog.getByRole("button", { name: "Close" }).click();
    await selection.getByRole("button", { name: "Clear run selection" }).click();
    return async () => {
      runs = runs.filter((run) => run.id !== id);
      await route.fulfill({ json: { deleted: [id], leftovers: [`/synthetic/${id}`] } });
      await page.locator(`a[href="/runs/${id}"]`).waitFor({ state: "detached" });
    };
  };
  const finishFirst = await startDelete("history-2000");
  const finishSecond = await startDelete("history-1999");
  await finishSecond();
  await notice.getByText("history-1999", { exact: true }).waitFor();
  await finishFirst();
  const done = notice.getByRole("button", { name: "Done" });
  await done.dblclick();
  assert.equal(await notice.getByRole("textbox").inputValue(), "/synthetic/history-2000");
  await done.press("Enter");
  await notice.waitFor({ state: "hidden" });

  // Losing the focused row must not transfer shortcuts to an unrelated first row.
  const focusRun = (i: number) => {
    const run = conversationRun(`focus-${String(i).padStart(3, "0")}`);
    run.spec.name = run.id;
    return run;
  };
  const inactive = async () => {
    await page.locator("tr.cursor").waitFor({ state: "detached" });
    await page.keyboard.press("x");
    await page.keyboard.press("Enter");
    const url = new URL(page.url());
    assert.equal(url.pathname, "/runs");
    assert.equal(url.hash, "");
  };
  runs = Array.from({ length: 101 }, (_, i) => focusRun(101 - i));
  await page.goto(`http://127.0.0.1:${address.port}/runs?flat=1`);
  await page.getByRole("link", { name: "focus-052" }).focus();
  const arrival = focusRun(102);
  runs.unshift(arrival);
  await send("run", arrival);
  await pages.getByText("1–50 of 102 rows").waitFor();
  await inactive();
  await page.keyboard.press("k");
  await page.locator("tr.cursor").getByLabel("Select focus-053").waitFor();
  runs = runs.filter((run) => run.id !== "focus-053");
  await send("deleted", { ids: ["focus-053"] });
  await inactive();
  await page.keyboard.press("j");
  await page.locator("tr.cursor").getByLabel("Select focus-102").waitFor();
  await search.fill("focus-101");
  await search.press("Enter");
  await inactive();

  // A detail round trip restores the actual row on page two, not its collapsed group.
  const group = "Sweep + 评测, #1";
  for (const run of runs) run.spec.group = group;
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  await page.getByText(group, { exact: true }).click();
  await pages.getByRole("combobox").selectOption("2");
  const link = page.locator("a.run-entry-link").nth(35);
  const id = await link.innerText();
  const beforeHover = page.url();
  await link.hover();
  await link.focus();
  assert.equal(page.url(), beforeHover);
  await link.click();
  await page.waitForURL(`**/runs/${id}`);
  await page.goBack();
  await pages.getByText("51–100 of 102 rows").waitFor();
  await page.locator("tr.cursor").getByLabel(`Select ${id}`).waitFor();
  await page.keyboard.press("x");
  await selection.getByText("1 selected", { exact: true }).waitFor();
  assert(await page.getByLabel(`Select ${id}`).isChecked());
  await page.reload();
  await pages.getByText("51–100 of 102 rows").waitFor();
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/runs/${id}`);

  // The automatic expansion disappears when the last active Run finishes.
  const finishing = focusRun(101);
  finishing.spec.group = group;
  runs = [{ ...finishing, state: "running", cleanup: "pending", endedAt: null }];
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  await page.getByRole("link", { name: finishing.id }).focus();
  runs = [finishing];
  await send("run", finishing);
  await page.getByLabel(`Select group ${group}`).waitFor();
  await inactive();

  // Retain selected ancestors across search and paging without mounting the whole tree.
  const stats = Array.from({ length: 2500 }, (_, i) => ({
    path: `study-${String(i).padStart(5, "0")}/results`,
    runs: 1,
    active: 0,
    jobs: 0,
    sizeBytes: 1024,
  }));
  runs = stats.map(({ path }, i) => ({ ...focusRun(i), folder: path }));
  await page.route("**/api/v1/folders", (route) => route.fulfill({ json: { folders: stats } }));
  await page.goto(`http://127.0.0.1:${address.port}/runs`);
  const sidebar = page.getByRole("navigation", { name: "Folders" });
  await sidebar.getByText("1–50 of 5000").waitFor();
  assert.equal(await sidebar.locator(".folder").count(), 51);
  await sidebar.getByRole("button", { name: "Next folders" }).press("Enter");
  await sidebar.getByText("51–100 of 5000").waitFor();
  const findFolder = page.getByRole("searchbox", { name: "Find folder" });
  const parent = "study-02499";
  const child = `${parent}/results`;
  await findFolder.fill(parent);
  const lastFolder = sidebar.getByRole("button", { name: child, exact: true });
  await lastFolder.press("Enter");
  await page.getByLabel("Select focus-2499").check();
  await findFolder.fill("unmatched");
  await sidebar.getByText("No matches").waitFor();
  assert.equal(await lastFolder.getAttribute("aria-pressed"), "true");
  await findFolder.clear();
  assert.equal(await sidebar.locator(".folder").count(), 53);
  await sidebar.getByRole("button", { name: parent, exact: true }).press("Enter");
  assert.equal(new URL(page.url()).searchParams.get("folder"), parent);
  await move.click();
  assert.equal(await folder.inputValue(), parent);
  await folder.clear();
  assert.equal(await dialog.locator("datalist option").count(), 50);
  await folder.fill(parent);
  await dialog.locator(`option[value="${child}"]`).waitFor({ state: "attached" });
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.setViewportSize({ width: 320, height: 820 });
  const picker = page.getByRole("combobox", { name: "Filter by folder" });
  assert.equal(await picker.inputValue(), parent);
  await findFolder.fill(parent);
  await picker.selectOption(child);
  await findFolder.clear();
  await page.getByRole("button", { name: "Next folders" }).press("Enter");
  assert.equal(await picker.inputValue(), child);
  assert.equal(await picker.locator("option").count(), 53);
  assert(await picker.evaluate((el) => el.getBoundingClientRect().right <= innerWidth + 1));
  await picker.selectOption("");
  assert.equal(new URL(page.url()).searchParams.get("folder"), null);

  // Hidden lists should neither tick nor render streamed rows until the tab returns.
  await page.setViewportSize({ width: 1280, height: 850 });
  const live: Run = {
    ...conversationRun("live-clock"),
    state: "running",
    endedAt: null,
    cleanup: "pending",
    exitCode: null,
  };
  live.spec.name = live.id;
  assert(live.startedAt);
  await page.clock.install({ time: Date.parse(live.startedAt) + 20_000 });
  runs = [live];
  await page.goto(`http://127.0.0.1:${address.port}/runs?flat=1#sel=live-clock`);
  const row = page.locator(".runs-table tbody tr").first();
  const elapsed = row.locator("td").last();
  await row.getByRole("link", { name: live.id }).focus();
  const visible = (value: DocumentVisibilityState) =>
    page.evaluate((state) => {
      Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);
  await visible("hidden");
  const before = await elapsed.innerText();
  assert.match(before, /^\d+s$/);
  await send("run", { ...live, spec: { ...live.spec, name: "Caught up" } });
  await page.clock.fastForward(60_000);
  assert.equal(await elapsed.innerText(), before);
  assert.equal(await row.locator("a:focus").innerText(), live.id);
  await visible("visible");
  await row.getByRole("link", { name: "Caught up" }).waitFor();
  assert.match(await elapsed.innerText(), /^1m /);
  assert(await row.getByRole("checkbox").isChecked());
  assert.equal(await row.locator("a:focus").innerText(), "Caught up");
  assert.deepEqual(errors, []);
} catch (error) {
  if (failedAssets.size) console.error("Failed scripts and stylesheets", [...failedAssets]);
  throw error;
} finally {
  olderRuns.resolve();
  olderGate.resolve();
  await browser.close();
  await server.close();
}
