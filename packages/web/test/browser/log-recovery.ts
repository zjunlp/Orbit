// Real Chromium with explicit API fixtures; no real worker/execution.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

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
const run = conversationRun("log-recovery-fixture");
Object.assign(run, { state: "running", cleanup: "pending", endedAt: null, exitCode: null });
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let log = "OLD_MATCH\nkeep-old\npartial-old";
let revision = "a".repeat(64);
let legacy = false;
let large = false;
const largeOffsets: number[] = [];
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
  if (path === `/api/v1/runs/${run.id}/metrics`)
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path === `/api/v1/runs/${run.id}/logs`) {
    const file = Buffer.from(log);
    const requested = Number(url.searchParams.get("offset") ?? 0);
    const expected = url.searchParams.get("revision");
    const size = large ? 50 * 1024 * 1024 : file.length;
    const reset = !legacy && ((expected !== null && expected !== revision) || requested > size);
    const offset = reset ? 0 : Math.min(size, requested);
    const next = large
      ? offset
      : Math.min(size, offset + Number(url.searchParams.get("limit") ?? 1024));
    // This size-only fixture checks window selection without allocating a 50 MiB response.
    if (large) largeOffsets.push(requested);
    return route.fulfill({
      json: {
        text: large ? "" : file.subarray(offset, next).toString(),
        offset,
        next,
        size,
        eof: false,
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
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}?tab=logs`);
  await textIs(log);
  const search = page.getByPlaceholder("Search logs…", { exact: true });
  await search.fill("OLD_MATCH");
  await page.getByText("1/1", { exact: true }).waitFor();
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
  await page.reload();
  await textIs("FRESH");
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
