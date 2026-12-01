// Real Chromium with explicit API/EventSource fixtures; no Docker execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-log-memory-browser-"));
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
page.setDefaultTimeout(30000);
await page.addInitScript(() => {
  class FixtureSource extends EventTarget {
    readyState = 1;
    static CLOSED = 2;
    constructor() {
      super();
      setTimeout(() => this.dispatchEvent(new Event("open")), 0);
    }
    close() {
      this.readyState = 2;
    }
  }
  Object.defineProperty(window, "EventSource", { value: FixtureSource });
});
const run = conversationRun("log-memory-fixture");
Object.assign(run, { state: "running", cleanup: "pending", endedAt: null, exitCode: null });
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let log = Buffer.from("BEGIN\n");
const revision = "a".repeat(64);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [run], next: null } });
  if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: run });
  if (path === `/api/v1/runs/${run.id}/events`) return route.fulfill({ json: { events: [] } });
  if (path === `/api/v1/runs/${run.id}/artifacts`)
    return route.fulfill({ json: { files: [], truncated: false } });
  if (path === `/api/v1/runs/${run.id}/metrics`)
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path === `/api/v1/runs/${run.id}/logs`) {
    const requested = Number(url.searchParams.get("offset") ?? 0);
    const offset = Math.min(requested, log.length);
    const next = Math.min(
      log.length,
      offset + Math.min(1024 * 1024, Number(url.searchParams.get("limit") ?? 1024)),
    );
    return route.fulfill({
      json: {
        text: log.subarray(offset, next).toString(),
        offset,
        next,
        size: log.length,
        eof: false,
        revision,
        reset: false,
      },
    });
  }
  unexpected.push(path);
  return route.fulfill({ status: 404, json: { error: "Unexpected fixture request" } });
});
const waitTail = async (tail: string) => {
  await page.waitForFunction(
    (ending) =>
      [...document.querySelectorAll(".logline .tx")].some((line) =>
        line.textContent?.endsWith(ending),
      ),
    tail,
  );
};
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}?tab=logs`);
  await waitTail("BEGIN");
  log = Buffer.concat([
    log,
    Buffer.from(`MISSING_PREFIX ${"x".repeat(3 * 1024 * 1024)} LONG_TAIL`),
  ]);
  await waitTail("LONG_TAIL");
  const longest = await page
    .locator(".logline .tx")
    .evaluateAll((lines) => Math.max(...lines.map((line) => line.textContent?.length ?? 0)));
  assert(longest <= 16384 + 2, `partial line retained ${longest} characters`);
  const limited = page.getByRole("status").filter({ hasText: "Search covers retained text only" });
  await limited.waitFor();
  assert.equal(await page.getByTitle("Download full log", { exact: true }).count(), 1);
  log = Buffer.concat([log, Buffer.from("\nAFTER_LONG\n")]);
  await waitTail("AFTER_LONG");
  assert.equal(
    await page.locator(".logline").filter({ hasText: "AFTER_LONG" }).locator(".ln").innerText(),
    "3",
  );
  await page.getByPlaceholder("Search logs…", { exact: true }).fill("LONG_TAIL");
  await page.getByText("1/1", { exact: true }).waitFor();
  await page.getByPlaceholder("Search logs…", { exact: true }).fill("MISSING_PREFIX");
  await page.getByText("0/0", { exact: true }).waitFor();
  await page.getByPlaceholder("Search logs…", { exact: true }).fill("");
  checks.push(
    "A 3 MiB line streamed across requests is bounded, marked, searchable within its tail, and preserves subsequent line numbering",
  );

  const cdp = await page.context().newCDPSession(page);
  const heap = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize;
  };
  const heaps: number[] = [];
  const block = Buffer.from(`${"z".repeat(1023)}\n`.repeat(24 * 1024));
  for (const phase of [1, 2, 3]) {
    if (phase === 2) await page.getByTitle("Follow output (f)", { exact: true }).click();
    log = Buffer.concat([log, block, Buffer.from(`STREAM_END_${phase}\n`)]);
    if (phase === 2) await page.getByRole("button", { name: /[\d,]+ new lines/ }).click();
    await waitTail(`STREAM_END_${phase}`);
    await limited.getByText(/older lines/).waitFor();
    heaps.push(await heap());
  }
  assert(
    (heaps[2] ?? 0) < (heaps[0] ?? 0) + 24 * 1024 * 1024,
    `retained heap grew across equal windows: ${heaps}`,
  );
  checks.push(
    "72 MiB of continued output evicts old preview text, preserves paused-follow feedback and reaches each final marker; collected JS heap stays within 24 MiB of the first full window",
  );
  for (const width of [320, 1024]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await limited.scrollIntoViewIfNeeded();
      assert(await limited.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
      await page.screenshot({ path: join(output, `log-memory-${width}-${theme}.png`) });
    }
  }
  checks.push("Preview limit and download guidance fits mobile/desktop in light and dark themes");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "results.json"),
    JSON.stringify({ checks, heaps, errors, unexpected }, null, 2),
  );
  console.log(JSON.stringify({ output, checks, heaps }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
