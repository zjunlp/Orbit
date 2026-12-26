// Real Chromium with explicit API fixtures; no real worker/execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-log-recovery-browser-"));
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
const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
page.setDefaultTimeout(15000);
await page.addInitScript(installRunStream);
const run = conversationRun("log-recovery-fixture");
Object.assign(run, { state: "running", cleanup: "pending", endedAt: null, exitCode: null });
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let log = "OLD_MATCH\nkeep-old\npartial-old";
let revision = "a".repeat(64);
let legacy = false;
let large = false;
let logReads = 0;
const offsets: number[] = [];
const historyGate = Promise.withResolvers<void>();
const tailGate = Promise.withResolvers<void>();
let holdTail = false;
let holdHistory = false;
let failHistory = false;
let failLogs = false;
const largeOffsets: number[] = [];
page.on("pageerror", (error) => errors.push(error.message));
// Development StrictMode can abort an initial request before any bytes arrive.
page.on("requestfinished", (request) => {
  const url = new URL(request.url());
  if (url.pathname.endsWith("/logs")) offsets.push(Number(url.searchParams.get("offset")));
});
await page.route("**/api/v1/**", async (route) => {
  const req = route.request();
  const url = new URL(req.url());
  const path = url.pathname;
  if (req.method() !== "GET") unexpected.push(`${req.method()} ${path}`);
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [run], next: null } });
  if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: run });
  if (path === `/api/v1/runs/${run.id}/events`) return route.fulfill({ json: { events: [] } });
  if (path === `/api/v1/runs/${run.id}/logs`) {
    logReads++;
    if (failLogs)
      return route.fulfill({ status: 503, json: { error: "Data directory unavailable" } });
    const requested = Number(url.searchParams.get("offset") ?? 0);
    if (holdTail && requested === -64 * 1024) await tailGate.promise;
    if (holdHistory && requested === 0) await historyGate.promise;
    if (failHistory && requested === 1024 * 1024)
      return route.fulfill({ status: 503, json: { error: "Earlier chunk unavailable" } });
    const file = Buffer.from(log);
    const expected = url.searchParams.get("revision");
    const size = large ? 50 * 1024 * 1024 : file.length;
    const reset = !legacy && ((expected !== null && expected !== revision) || requested > size);
    const offset = reset
      ? 0
      : requested < 0
        ? Math.max(0, size + requested)
        : Math.min(size, requested);
    let next = large
      ? offset
      : Math.min(size, offset + Number(url.searchParams.get("limit") ?? 1024));
    // Match the reader's UTF-8 boundary so a chunk never splits a character.
    while (next > offset && ((file[next] ?? 0) & 0xc0) === 0x80) next--;
    // This size-only fixture checks window selection without allocating a 50 MiB response.
    if (large) largeOffsets.push(offset);
    return route.fulfill({
      json: {
        text: large ? "" : file.subarray(offset, next).toString(),
        offset,
        next,
        size,
        eof: run.state === "succeeded" && next === size,
        ...(!legacy ? { revision, reset } : {}),
      },
    });
  }
  unexpected.push(`${req.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
const textIs = async (text: string) => {
  await page.waitForFunction(
    (expected) =>
      [...document.querySelectorAll(".logline .tx")].map((el) => el.textContent).join("\n") ===
      expected,
    text,
  );
};
const visibility = (value: "visible" | "hidden") =>
  page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
  }, value);
// Hold one reply even if a state change or navigation cancels its request.
async function holdNextPoll(trigger?: () => Promise<void>) {
  await page.evaluate(() => {
    delete document.body.dataset.held;
    delete document.body.dataset.aborted;
    const original = window.fetch;
    window.fetch = async (input, init) => {
      if (!String(input).includes("/logs?")) return original(input, init);
      window.fetch = original;
      const response = await original(input);
      init?.signal?.addEventListener("abort", () => {
        document.body.dataset.aborted = "yes";
      });
      document.body.dataset.held = "yes";
      await new Promise((resolve) => window.addEventListener("release", resolve, { once: true }));
      return response;
    };
  });
  await trigger?.();
  await page.waitForFunction(() => document.body.dataset.held === "yes");
}
async function releaseAbortedPoll() {
  assert.equal(await page.evaluate(() => document.body.dataset.aborted), "yes");
  await page.evaluate(() => window.dispatchEvent(new Event("release")));
  await page.waitForTimeout(100);
}
try {
  const initial = log;
  log = "";
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}?tab=logs`);
  const footer = page.locator(".run-logs .toolbar.faint");
  await page.getByText("No output yet", { exact: true }).waitFor();
  await footer.getByText("0 lines · 0 B").waitFor();
  failLogs = true;
  log = initial;
  await page.reload();
  await page.getByText("Could not load logs").waitFor();
  assert.doesNotMatch(await footer.innerText(), /0 lines|0 B|live|complete|collecting/);
  await page.getByRole("alert").filter({ hasText: "Data directory unavailable" }).waitFor();
  failLogs = false;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await textIs(log);
  failLogs = true;
  const retry = page.getByRole("button", { name: "Retry now" });
  await retry.waitFor();
  await textIs(log);
  assert.match(await footer.innerText(), /3 lines.*Last loaded output/s);
  failLogs = false;
  await retry.click();
  await footer.getByText("live", { exact: true }).waitFor();
  checks.push("Empty logs, unavailable logs and retained output have distinct states until retry.");

  const search = page.getByRole("textbox", { name: "Search logs", exact: true });
  await search.fill("OLD_MATCH");
  await page.getByText("1/1", { exact: true }).waitFor();
  const only = page.getByRole("button", { name: "Only matches" });
  const regex = page.getByRole("button", { name: "Regular expression", exact: true });
  await only.click();
  await regex.click();
  await search.fill("[");
  await textIs(log);
  assert.equal(await search.getAttribute("aria-invalid"), "true");
  assert.equal(
    await search.evaluate((input) => input.ariaDescribedByElements?.[0]?.textContent),
    "Invalid regex",
  );
  assert(await only.isDisabled());
  assert.equal(await only.getAttribute("aria-pressed"), "false");
  await search.fill("OLD_MATCH");
  await textIs("OLD_MATCH");
  assert.equal(await search.getAttribute("aria-invalid"), "false");
  assert.equal(await only.getAttribute("aria-pressed"), "true");
  await only.click();
  await regex.click();
  await textIs(log);
  checks.push("An invalid regex suspends filtering and its accessible state until corrected.");
  await page.locator(".logline .ln").first().click();
  assert.equal(new URL(page.url()).hash, "#L1");
  const replacement = "NEW_MATCH\nkeep-new\npartial-new";
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(log));
  log = replacement;
  revision = "b".repeat(64);
  await textIs(log);
  await page.getByText("0/0", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.equal(await page.locator(".logline.hl").count(), 0);
  const notice = page.getByRole("status").filter({ hasText: "Log was replaced or shortened." });
  await notice.waitFor();
  await search.fill("NEW_MATCH");
  await page.getByText("1/1", { exact: true }).waitFor();
  checks.push(
    "Same-length replacement clears old lines, partial text, search cache and selected line hash",
  );

  log = "RECOVERED_FIRST\nRECOVERED_SECOND\nRECOVERED_FINAL";
  revision = "c".repeat(64);
  await textIs(log);
  await search.fill("");
  checks.push(
    "Recovery generation replays the complete new source after it grows beyond the old cursor",
  );

  legacy = true;
  log = "SHORT\n";
  await textIs("SHORT");
  log = "";
  await page.getByText("No output yet", { exact: true }).waitFor();
  log = "FRESH\n";
  await textIs("FRESH");
  assert.equal(await page.locator(".logline .ln").first().innerText(), "1");
  checks.push(
    "Legacy replies without source metadata recover from truncation, empty files and renewed output",
  );

  legacy = false;
  offsets.length = 0;
  await page.reload();
  await textIs("FRESH");
  assert.equal(offsets[0], -64 * 1024);
  await visibility("hidden");
  const pausedReads = logReads;
  await sendRunEvent(page, "error");
  log += "AFTER_RECONNECT\n";
  await sendRunEvent(page, "open");
  await page.waitForTimeout(1200);
  assert.equal(logReads, pausedReads);
  await visibility("visible");
  await textIs("FRESH\nAFTER_RECONNECT");
  checks.push("A hidden tab pauses log reads across a stream reconnect and catches up on return.");
  large = true;
  revision = "d".repeat(64);
  for (let i = 0; i < 50 && !largeOffsets.includes(2 * 1024 * 1024); i++)
    await page.waitForTimeout(100);
  assert(largeOffsets.includes(2 * 1024 * 1024), "replacement must select the last 48 MiB");
  large = false;
  log = "CURRENT\n";
  await textIs("CURRENT");
  checks.push(
    "A replaced source over 48 MiB retains the browser tail window limit (size-only fixture)",
  );

  for (const width of [320, 390, 1024]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await notice.scrollIntoViewIfNeeded();
      assert(await notice.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      const box = await notice.boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1);
      await page.screenshot({ path: join(output, `log-recovery-${width}-${theme}.png`) });
    }
  }
  checks.push("Recovery guidance fits 320/390/1024 px in light and dark themes");

  log = "测试 🪐\n".repeat(102_000);
  const linked = new URL(page.url());
  linked.hash = "L100500";
  await page.goto(linked.href);
  offsets.length = 0;
  await page.reload();
  const selected = page.locator(".logline.hl");
  await selected.waitFor({ timeout: 4000 });
  assert.equal(offsets[0], -48 * 1024 * 1024);
  assert.equal(await selected.locator(".ln").innerText(), "100500");
  assert.equal(await selected.locator(".tx").innerText(), "测试 🪐");
  await page.evaluate(() => {
    location.hash = "L9500";
  });
  await selected.getByText("9500", { exact: true }).waitFor({ timeout: 4000 });
  await page.evaluate(() => {
    location.hash = "L5";
  });
  await page.getByText(/outside the retained log/).waitFor();
  assert.equal(await selected.count(), 0);
  checks.push(
    "Retained UTF-8 lines open by original number after eviction and same-page hash changes; missing lines are reported.",
  );

  await holdNextPoll();
  run.id = "different-run";
  log = "OTHER_RECORD\n";
  await page.evaluate((id) => {
    history.pushState(null, "", `/runs/${id}?tab=logs`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, run.id);
  await textIs("OTHER_RECORD");
  await releaseAbortedPoll();
  assert.equal(await page.locator(".logline .tx").innerText(), "OTHER_RECORD");
  checks.push("Switching Runs aborts the old log poll and isolates its late reply.");

  await holdNextPoll();
  log = "FINAL_RECORD\n";
  revision = "e".repeat(64);
  run.state = "succeeded";
  run.cleanup = "done";
  await sendRunEvent(page, "run", run);
  await textIs("FINAL_RECORD");
  await releaseAbortedPoll();
  assert.equal(await page.locator(".logline .tx").innerText(), "FINAL_RECORD");
  checks.push("A slow poll is cancelled on completion; a late reply cannot replace the final log.");

  log = `ERROR historical-marker\n${`${"x".repeat(1023)}\n`.repeat(1200)}TAIL_MARKER\n`;
  const url = page.url();
  const latest = page.getByText("TAIL_MARKER", { exact: true });
  const earlier = page.getByRole("button", { name: "Load earlier lines", exact: true });
  const openTail = async () => {
    offsets.length = 0;
    await page.goto(url);
    await latest.waitFor();
    assert.deepEqual(offsets, [-64 * 1024]);
    assert.equal(await page.locator(".logline .ln").count(), 0);
    assert(await earlier.isVisible());
  };
  await page.setViewportSize({ width: 320, height: 900 });
  await openTail();
  const scope = page.getByRole("status").filter({ hasText: "Latest output only" });
  assert(await scope.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({ path: join(output, "latest-320.png") });
  holdHistory = true;
  failHistory = true;
  await search.fill("historical-marker");
  await search.press("Enter");
  await scope.getByText(/Loading earlier lines/).waitFor();
  assert(await latest.isVisible());
  assert.equal(await page.getByText("0/0", { exact: true }).count(), 0);
  log += "APPENDED_DURING_HISTORY\n";
  holdHistory = false;
  historyGate.resolve();
  await page.getByText(/Earlier chunk unavailable/).waitFor();
  assert(await latest.isVisible());
  failHistory = false;
  await page.getByRole("button", { name: "Retry now" }).click();
  await page.locator(".logline mark.cur").filter({ hasText: "historical-marker" }).waitFor();
  assert.equal(offsets.filter((offset) => offset === 0).length, 1);
  assert(offsets.filter((offset) => offset === 1024 * 1024).length >= 2);
  await search.fill("");
  await page.getByTitle("Follow output (f)").click();
  await page.getByText("APPENDED_DURING_HISTORY", { exact: true }).waitFor();
  assert.equal(await latest.count(), 1);
  checks.push(
    "An initial tail uses one 64 KiB request. Search retains it through a failed history read, retries at the failed offset and catches up with appended output.",
  );

  await openTail();
  await earlier.click();
  await page.locator(".logline .ln").first().waitFor();
  assert(offsets.includes(0));
  await openTail();
  await page.locator(".logview").evaluate((pane) => {
    pane.scrollTop = 0;
  });
  await page.locator(".logline .ln").first().waitFor();
  assert(offsets.includes(0));
  const topLine = Buffer.from(log)
    .subarray(0, -64 * 1024)
    .toString()
    .split("\n").length;
  await page.waitForFunction((expected) => {
    const pane = document.querySelector(".logview");
    if (!pane) return false;
    const top = pane.getBoundingClientRect().top;
    const first = [...pane.querySelectorAll(".logline")].find(
      (row) => row.getBoundingClientRect().bottom > top,
    );
    return Number(first?.querySelector(".ln")?.textContent) === expected;
  }, topLine);
  await openTail();
  await page.getByRole("button", { name: "Find errors" }).click();
  await selected.getByText("1", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "#L1");
  offsets.length = 0;
  await page.goto(`${url}&err=1`);
  await selected.getByText("1", { exact: true }).waitFor();
  assert.equal(offsets[0], -48 * 1024 * 1024);
  checks.push(
    "Explicit history, scrolling to the top and error navigation recover earlier lines. Deep links skip the provisional tail.",
  );

  holdTail = true;
  offsets.length = 0;
  await page.goto(url);
  await search.fill("TAIL_MARKER");
  await search.press("Enter");
  tailGate.resolve();
  await page.locator(".logline mark.cur").filter({ hasText: "TAIL_MARKER" }).waitFor();
  assert.deepEqual(offsets, [-64 * 1024, 0, 1024 * 1024]);
  checks.push("Searching before the first response reuses the pending tail and waits for history.");

  await openTail();
  await holdNextPoll(() => search.fill("historical-marker"));
  await search.press("Enter");
  await scope.getByRole("button", { name: "Stop loading and clear search" }).waitFor();
  assert(await scope.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await search.fill("");
  await earlier.waitFor({ timeout: 2000 });
  await releaseAbortedPoll();
  assert(await latest.isVisible());
  assert.equal(await page.locator(".logline .ln").count(), 0);
  await holdNextPoll(() => earlier.click());
  await search.fill("historical-marker");
  await search.fill("");
  assert.equal(await page.evaluate(() => document.body.dataset.aborted), undefined);
  await scope.getByRole("button", { name: "Stop loading earlier lines" }).press("Enter");
  await earlier.waitFor();
  await releaseAbortedPoll();
  assert(await latest.isVisible());
  assert.equal(await page.locator(".logline .ln").count(), 0);
  checks.push(
    "Clearing a search cancels its pending history. Explicit history remains active until stopped. Late replies cannot replace the tail.",
  );

  run.state = "running";
  run.cleanup = "pending";
  await openTail();
  failHistory = true;
  await search.fill("historical-marker");
  await page.getByText(/Earlier chunk unavailable/).waitFor();
  const resumeAt = Buffer.byteLength(log);
  log += "LIVE_AFTER_CLEAR\n";
  await search.fill("");
  await page.getByText("LIVE_AFTER_CLEAR", { exact: true }).waitFor({ timeout: 3000 });
  assert(offsets.includes(resumeAt));
  assert.equal(offsets.filter((offset) => offset < 0).length, 1);
  assert.equal(await page.getByText(/Earlier chunk unavailable/).count(), 0);
  assert.equal(await latest.count(), 1);
  failHistory = false;
  checks.push("Clearing a failed history search resumes live output at the last displayed byte.");

  log = "";
  Object.assign(run, {
    id: "manual-queue",
    state: "queued",
    placement: { mode: "manual" },
    reason: "waiting for manual placement",
    startedAt: null,
    endedAt: null,
    cleanup: "pending",
  });
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}?tab=logs`);
  const assign = page.getByRole("link", { name: "Assign resources" });
  await assign.waitFor();
  assert.equal(await assign.getAttribute("href"), "/resources?queue=manual-queue");
  run.stopRequested = "cancel";
  await sendRunEvent(page, "run", run);
  await page.getByRole("heading", { name: "Cancellation requested" }).waitFor();
  assert.equal(await assign.count(), 0);
  assert.doesNotMatch(await page.locator(".empty").innerText(), /waiting for manual/i);
  checks.push("Manual assignment in empty logs gives way to a queued cancellation request.");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} finally {
  tailGate.resolve();
  historyGate.resolve();
  await browser.close();
  await server.close();
}
