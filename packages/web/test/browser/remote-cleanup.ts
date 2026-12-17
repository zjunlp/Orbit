// Real Chromium, explicit API replies; no cancellation reaches a real daemon or worker.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-remote-cleanup-browser-"));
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
const run = conversationRun("remote-cleanup-fixture");
Object.assign(run, {
  state: "lost",
  remote: true,
  node: "synthetic-worker",
  cleanup: "failed",
  reason: "Synthetic worker removed",
  exitCode: null,
  lease: {
    id: "lease-fixture",
    runId: run.id,
    node: "synthetic-worker",
    gpuIds: [],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: run.createdAt,
    releasedAt: null,
  },
});
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let cancels = 0;
let release = () => {};
const gate = new Promise<void>((resolve) => {
  release = resolve;
});
page.on("pageerror", (error) => errors.push(error.message));
page.on("dialog", (dialog) => void dialog.accept());
await page.route("**/api/v1/**", async (route) => {
  const req = route.request();
  const path = new URL(req.url()).pathname;
  if (path === `/api/v1/runs/${run.id}/cancel` && req.method() === "POST") {
    cancels++;
    if (cancels === 1)
      return route.fulfill({ status: 503, json: { error: "Synthetic cancellation unavailable" } });
    await gate;
    run.stopRequested = "cancel";
    return route.fulfill({ json: run });
  }
  if (req.method() !== "GET") unexpected.push(`${req.method()} ${path}`);
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path === "/api/v1/health") return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  if (path === "/api/v1/runs") return route.fulfill({ json: { runs: [run], next: null } });
  if (path === `/api/v1/runs/${run.id}`) return route.fulfill({ json: run });
  if (path === `/api/v1/runs/${run.id}/events`) return route.fulfill({ json: { events: [] } });
  if (path === `/api/v1/runs/${run.id}/artifacts`)
    return route.fulfill({ json: { files: [], truncated: false } });
  if (path === `/api/v1/runs/${run.id}/metrics`)
    return route.fulfill({ json: { series: [], summary: {}, invalidLines: 0 } });
  if (path === `/api/v1/runs/${run.id}/logs`)
    return route.fulfill({
      json: { text: "Synthetic partial log\n", offset: 0, next: 22, eof: true },
    });
  unexpected.push(`${req.method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/runs/${run.id}`);
  const recovery = page.getByRole("region", { name: "Remote cleanup", exact: true });
  await recovery.getByText("Remote cleanup is unconfirmed", { exact: true }).waitFor();
  assert.equal(
    await page
      .getByRole("button", { name: "Delete run", exact: true, includeHidden: true })
      .count(),
    0,
  );
  assert.equal(
    await recovery
      .getByRole("link", { name: "View worker resources", exact: true })
      .getAttribute("href"),
    "/resources?node=synthetic-worker",
  );
  await recovery.getByText("Its resource reservation remains active.", { exact: false }).waitFor();
  await page.getByText("logs may be incomplete", { exact: true }).waitFor();
  checks.push(
    "Lost execution exposes retained reservations, incomplete evidence and worker recovery guidance without offering deletion",
  );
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
      await page.screenshot({ path: join(output, `remote-cleanup-${width}-${theme}.png`) });
    }
  }
  checks.push("Recovery information and actions fit 320/390/1024 px light/dark layouts");
  await page.getByRole("button", { name: "Cancel on worker", exact: true }).click();
  await page
    .getByText("Cancel failed: Synthetic cancellation unavailable", { exact: true })
    .waitFor();
  const retry = page.getByRole("button", { name: "Cancel on worker", exact: true });
  assert(await retry.isEnabled());
  await retry.click();
  const pending = page.getByRole("button", { name: "Requesting cancellation…", exact: true });
  await pending.waitFor();
  assert(await pending.isDisabled());
  release();
  await recovery
    .getByRole("status")
    .getByText("Cancellation requested; waiting for worker confirmation.", { exact: true })
    .waitFor();
  assert(
    await page.getByRole("button", { name: "Cancellation requested", exact: true }).isDisabled(),
  );
  assert.equal(cancels, 2);
  await page.reload();
  await recovery.getByRole("status").waitFor();
  assert(
    await page.getByRole("button", { name: "Cancellation requested", exact: true }).isDisabled(),
  );
  checks.push(
    "Failed cancellation can be retried; in-flight and accepted requests disable duplicates, and pending status survives reload",
  );
  run.cleanup = "done";
  assert(run.lease);
  run.lease.state = "released";
  run.lease.releasedAt = new Date().toISOString();
  await page.reload();
  await page
    .getByText("Cleanup is marked complete; the lost outcome is retained.", {
      exact: false,
    })
    .waitFor();
  assert.equal(await recovery.count(), 0);
  // Deletion is a rare, destructive action kept in the header's More menu.
  await page.locator(".more-menu summary").click();
  await page.getByRole("button", { name: "Delete run", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await page.getByText("logs may be incomplete", { exact: true }).waitFor();
  checks.push(
    "Confirmed cleanup clears the warning while retaining the lost outcome and incomplete-evidence label",
  );
  Object.assign(run, {
    state: "running",
    remote: false,
    node: "synthetic-local",
    cleanup: "pending",
    stopRequested: null,
    endedAt: null,
  });
  if (run.lease) {
    run.lease.state = "active";
    run.lease.releasedAt = null;
  }
  await page.reload();
  await page.getByRole("button", { name: "Cancel run", exact: true }).click();
  const localRetry = page.getByRole("button", { name: "Retry cancellation", exact: true });
  await localRetry.waitFor();
  assert(await localRetry.isEnabled());
  await page.getByRole("status").getByText("Cancellation requested.", { exact: false }).waitFor();
  assert.equal(cancels, 3);
  checks.push(
    "Local cancellation remains retryable after acceptance because a transient Docker stop failure may need another attempt",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify({ evidence: "real Chromium; explicit API fixtures", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify({ error: String(error), errors, unexpected, checks }, null, 2),
  );
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`Remote cleanup browser failed: ${output}`);
  throw error;
} finally {
  release();
  await browser.close();
  await server.close();
}
