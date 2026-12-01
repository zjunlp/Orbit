// Real Chromium with explicit synthetic API fixtures; no containers or Agent calls are started.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Run } from "@zjunlp/orbit/contracts";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-environments-fixture-browser-"));
function environment(index: number): Run {
  const id = `environment-${String(index).padStart(3, "0")}`;
  const base = conversationRun(id);
  return Run.parse({
    ...base,
    spec: {
      ...base.spec,
      name: `Fixture ${id}`,
      timeoutMin: 120,
      warm: {},
    },
    state: "running",
    cleanup: "pending",
    endedAt: null,
    containerId: `synthetic-container-${id}`,
    lease: {
      id: `lease-${id}`,
      runId: id,
      node: "synthetic",
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: base.createdAt,
      releasedAt: null,
    },
    warm: { startupMs: 1234, readyAt: base.createdAt, closing: false, steps: [] },
  });
}
const rows = Array.from({ length: 130 }, (_, i) => environment(i));
const selected = rows[95];
assert(selected);
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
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
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.setDefaultTimeout(15_000);
const errors: string[] = [];
const unexpected: string[] = [];
const checks: string[] = [];
let failStatus = false;
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const url = new URL(route.request().url());
  const path = url.pathname;
  if (path === "/api/v1/stream") {
    await route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
    return;
  }
  let body: unknown;
  if (path === "/api/v1/health") body = { ok: true };
  else if (path === "/api/v1/runs") {
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    const runs = rows.slice(0, limit);
    const last = runs.at(-1);
    body = {
      runs,
      next: last && rows.length > limit ? { id: last.id, createdAt: last.createdAt } : null,
    };
  } else if (path === `/api/v1/runs/${selected.id}/warm`) {
    if (failStatus) {
      await route.fulfill({ status: 503, json: { error: "Synthetic temporary status failure" } });
      return;
    }
    body = selected;
  } else if (path === "/api/v1/benchmarks") body = { benchmarks: [] };
  else {
    unexpected.push(`${route.request().method()} ${path}`);
    await route.fulfill({ status: 404, json: { error: "Unexpected synthetic fixture request" } });
    return;
  }
  await route.fulfill({ json: body });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=environments`);
  await page.waitForFunction(
    () => document.querySelectorAll(".warm-environment-item").length === 60,
  );
  await page.getByRole("button", { name: "Load earlier environments", exact: true }).click();
  await page.waitForFunction(
    () => document.querySelectorAll(".warm-environment-item").length === 120,
  );
  rows.unshift(environment(999));
  await page.getByRole("button", { name: /Fixture environment-999/ }).waitFor();
  assert.equal(await page.locator(".warm-environment-item").count(), 120);
  assert.equal(await page.getByRole("button", { name: /Fixture environment-059/ }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /Fixture environment-060/ }).count(), 1);
  checks.push(
    "Expanded history refreshes as one window when new environments arrive, without a page-boundary gap",
  );

  const older = rows.find((run) => run.id === "environment-100");
  assert(older?.lease);
  older.state = "succeeded";
  older.cleanup = "done";
  older.lease.state = "released";
  await page.getByRole("button", { name: /Fixture environment-100.*Succeeded/ }).waitFor();
  checks.push("The expanded older history receives current execution states during polling");

  await page.getByRole("button", { name: /Fixture environment-095/ }).click();
  const command = page.getByRole("textbox", { name: "Command", exact: true });
  await command.fill("echo retained-draft");
  await page.getByText("Reserved resources", { exact: true }).waitFor();
  failStatus = true;
  await page.getByRole("alert").filter({ hasText: "Status update failed" }).waitFor();
  assert.equal(await command.inputValue(), "echo retained-draft");
  assert.equal(
    await page
      .getByRole("button", { name: "Run command in this container", exact: true })
      .isDisabled(),
    true,
  );
  await page
    .getByRole("button", { name: "Stop environment now", exact: true })
    .isDisabled()
    .then((disabled) => assert.equal(disabled, false));
  failStatus = false;
  await page.getByRole("button", { name: "Retry status", exact: true }).click();
  await page.waitForFunction(() => {
    const form = document.querySelector('textarea[aria-label="Command"]')?.closest("form");
    return form?.querySelector('button[type="submit"]')?.matches(":enabled");
  });
  assert.equal(await command.inputValue(), "echo retained-draft");
  checks.push(
    "Temporary status failures preserve drafts, retain the stop action, and block new commands until retry succeeds",
  );

  await page.locator('[data-workflow="scenarios"]').click();
  await page.locator('[data-workflow="environments"]').click();
  await command.waitFor();
  assert.equal(await command.inputValue(), "echo retained-draft");
  assert(new URL(page.url()).searchParams.get("environment") === selected.id);
  checks.push(
    "Tab navigation retains the selected older environment and its pending command draft",
  );

  assert(selected.lease && selected.warm);
  selected.state = "succeeded";
  selected.cleanup = "done";
  selected.containerId = null;
  selected.lease.state = "released";
  selected.warm.closing = true;
  await page.getByText("reservation released", { exact: false }).waitFor();
  await page.getByText("Resource request", { exact: true }).waitFor();
  assert.equal(await page.getByText("Closing after this command", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Ready for the next command", { exact: true }).count(), 0);
  assert.equal(await command.count(), 0);
  await page.getByText("Cleanup: done", { exact: true }).waitFor();
  checks.push(
    "Completed environments show released resources and confirmed cleanup, without stale readiness or closing actions",
  );

  await page.screenshot({ path: join(output, "closed-desktop-dark.png"), fullPage: true });
  await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
  await page.screenshot({ path: join(output, "closed-desktop-light.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ["light", "dark"]) {
    if (theme === "dark")
      await page.getByRole("button", { name: "Toggle theme", exact: true }).click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    assert.equal(overflow, false, `${theme} mobile layout overflows`);
    await page.screenshot({ path: join(output, `closed-mobile-${theme}.png`), fullPage: true });
  }
  checks.push("Desktop and 390px mobile layouts remain usable in both light and dark themes");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "checks.json"),
    JSON.stringify({ evidence: "synthetic API; no experiment execution", checks }, null, 2),
  );
  console.log(JSON.stringify({ output, checks }, null, 2));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  await writeFile(join(output, "failure.txt"), String(error));
  console.error(`Environment fixture browser check failed: ${output}`);
  throw error;
} finally {
  await context.close();
  await browser.close();
  await server.close();
}
