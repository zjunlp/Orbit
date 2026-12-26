// Real Chromium with explicit API and EventSource fixtures; no real worker/execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-remote-records-browser-"));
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
await page.addInitScript(() => {
  class FixtureSource extends EventTarget {
    readyState = 1;
    static CLOSED = 2;
    constructor() {
      super();
      window.addEventListener("orbit-fixture-run", (event) => {
        this.dispatchEvent(
          new MessageEvent("run", { data: JSON.stringify((event as CustomEvent).detail) }),
        );
      });
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.defineProperty(window, "EventSource", { value: FixtureSource });
});
const run = conversationRun("remote-records-fixture");
Object.assign(run, {
  remote: true,
  node: "synthetic-worker",
  cleanup: "done",
  recordSync: "pending",
});
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let log = "FIRST_COLLECTED_LINE\n";
let failLogs = true;
let logCalls = 0;
let metricPhase = 0;
let finished = false;
page.on("pageerror", (error) => errors.push(error.message));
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
  if (path === `/api/v1/runs/${run.id}/artifacts`)
    return route.fulfill({ json: { files: [], truncated: false } });
  if (path === `/api/v1/runs/${run.id}/metrics`) {
    const value = metricPhase === 2 ? 0.125 : 0.5;
    return route.fulfill({
      json: metricPhase
        ? {
            series: [{ key: "final/loss", points: [[1, value]] }],
            summary: { "final/loss": value },
            invalidLines: 0,
          }
        : { series: [], summary: {}, invalidLines: 0 },
    });
  }
  if (path === `/api/v1/runs/${run.id}/logs`) {
    logCalls++;
    if (failLogs)
      return route.fulfill({ status: 503, json: { error: "Synthetic log transfer unavailable" } });
    const file = Buffer.from(log);
    const requested = Number(url.searchParams.get("offset") ?? 0);
    const offset =
      requested < 0 ? Math.max(0, file.length + requested) : Math.min(file.length, requested);
    const next = Math.min(file.length, offset + Number(url.searchParams.get("limit") ?? 1024));
    return route.fulfill({
      json: {
        text: file.subarray(offset, next).toString(),
        offset,
        next,
        size: file.length,
        eof: finished && next === file.length,
      },
    });
  }
  unexpected.push(`${req.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}?tab=logs`);
  await page.getByText("Could not load logs", { exact: true }).waitFor();
  failLogs = false;
  await page.getByText("FIRST_COLLECTED_LINE", { exact: true }).waitFor();
  const recovery = page.getByRole("region", { name: "Remote records", exact: true });
  await recovery.getByText("Records are still syncing", { exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "Delete run", exact: true, includeHidden: true })
      .count(),
    0,
  );
  assert.equal(await page.getByTitle("Download collected log", { exact: true }).count(), 1);
  const before = logCalls;
  await page.waitForTimeout(2400);
  assert(logCalls >= before + 2, "empty terminal polls must keep retrying");
  checks.push(
    "Finished execution retries an initial failure and empty log polls; sync status and partial download are explicit",
  );
  failLogs = true;
  await page
    .getByRole("status")
    .getByText(/Log refresh failed/)
    .waitFor();
  await page.getByText("FIRST_COLLECTED_LINE", { exact: true }).waitFor();
  failLogs = false;
  log += "LATE_FINAL_LINE\n";
  await page.getByText("LATE_FINAL_LINE", { exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("status")
      .getByText(/Log refresh failed/)
      .count(),
    0,
  );
  checks.push(
    "A later transfer failure retains displayed lines, exposes retry status and recovers automatically",
  );
  await page.getByRole("link", { name: "Overview", exact: true }).click();
  await page.locator(".logpeek").getByText("LATE_FINAL_LINE", { exact: true }).waitFor();
  failLogs = true;
  const retry = page.getByRole("button", { name: "Retry log tail" });
  await retry.waitFor();
  await page.getByText(/Showing previous output/).waitFor();
  await page.locator(".logpeek").getByText("LATE_FINAL_LINE", { exact: true }).waitFor();
  log += "RECOVERED_TAIL\n";
  failLogs = false;
  await retry.click();
  await page.locator(".logpeek").getByText("RECOVERED_TAIL", { exact: true }).waitFor();
  assert.equal(await retry.count(), 0);
  checks.push("Overview marks a stale tail after a failed poll and restores fresh text on retry");
  await page.getByRole("link", { name: /^Metrics/ }).click();
  await page.getByText("No metrics yet", { exact: true }).waitFor();
  metricPhase = 1;
  await page.getByRole("cell", { name: "0.5", exact: true }).first().waitFor();
  for (const width of [320, 390, 1024]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await recovery.scrollIntoViewIfNeeded();
      assert(await recovery.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      const box = await recovery.boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width + 1);
      await page.screenshot({ path: join(output, `remote-records-${width}-${theme}.png`) });
    }
  }
  checks.push(
    "Pending metrics keep polling after execution; record guidance fits 320/390/1024 px in both themes",
  );
  metricPhase = 2;
  finished = true;
  run.recordSync = "complete";
  await page.evaluate(
    (value) => window.dispatchEvent(new CustomEvent("orbit-fixture-run", { detail: value })),
    run,
  );
  await page.getByRole("cell", { name: "0.125", exact: true }).first().waitFor();
  assert.equal(await recovery.count(), 0);
  // Deletion is a rare, destructive action kept in the header's More menu.
  await page.locator(".more-menu summary").click();
  await page.getByRole("button", { name: "Delete run", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Logs", exact: true }).click();
  await page.getByText("LATE_FINAL_LINE", { exact: true }).waitFor();
  assert.equal(await page.getByTitle("Download full log", { exact: true }).count(), 1);
  await page.waitForTimeout(1200);
  const finalCalls = logCalls;
  await page.waitForTimeout(1400);
  assert.equal(logCalls, finalCalls, "fully drained logs must stop polling");
  checks.push(
    "Sync completion refreshes final metrics without reload, removes pending guidance and stops log polling at EOF",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify({ checks, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
