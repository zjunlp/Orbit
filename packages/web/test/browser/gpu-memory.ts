// Real Chromium; synthetic API and GPU telemetry, production capacity projection. No GPU/Docker/model.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import {
  Lease,
  NodeResources,
  Run,
  type RunSpecInput,
} from "../../../orbit/src/contracts/index.ts";
import { gpuCapacity } from "../../../orbit/src/resources/gpu-capacity.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-gpu-memory-browser-"));
const checks: string[] = [];
const errors: string[] = [];
const unexpected: string[] = [];
const preflights: RunSpecInput[] = [];
let writes = 0;
const runs = ["a", "b"].map((suffix) => {
  const base = conversationRun(`shared-${suffix}`);
  return Run.parse({
    ...base,
    state: "running",
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...base.spec,
      name: `Shared GPU task ${suffix.toUpperCase()}`,
      resources: { cpus: 1, memGB: 1, gpus: 1, gpuReservationGB: 4 },
    },
  });
});
const waiting = ["protected-head", "waiting-small"].map((id, i) => {
  const base = conversationRun(id);
  return Run.parse({
    ...base,
    state: "queued",
    startedAt: null,
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...base.spec,
      name: i ? "Small queued experiment" : "Large queued experiment",
      resources: { cpus: 1, memGB: 1, gpus: 1, gpuReservationGB: i ? 2 : 18 },
    },
    reason: i
      ? "waiting for queued run protected-head; its needed capacity is protected"
      : "waiting for shared GPU memory; capacity protected on synthetic while active leases clear",
    queue: i
      ? { blockedBy: [{ node: "synthetic", runId: "protected-head" }] }
      : { protectedOn: "synthetic", blockedBy: [] },
  });
});
const leases = runs.map((run) =>
  Lease.parse({
    id: `lease-${run.id}`,
    runId: run.id,
    node: "synthetic",
    gpuIds: ["GPU-fixture"],
    roles: [{ role: "main", gpuIds: ["GPU-fixture"], cpus: 1, memGB: 1, gpuReservationGB: 4 }],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: run.createdAt,
    releasedAt: null,
  }),
);
const resources = NodeResources.parse({
  node: "synthetic",
  probedAt: new Date().toISOString(),
  gpuSharingVersion: 1,
  gpus: [
    {
      index: 0,
      uuid: "GPU-fixture",
      name: "Synthetic 24 GiB GPU",
      memTotalMiB: 24576,
      memUsedMiB: 8192,
      memoryReliable: true,
      utilPct: 20,
      externalMemMiB: 8192,
      available: false,
      processes: [
        {
          pid: 1,
          memMiB: 4096,
          runId: runs[0]?.id,
          user: null,
          command: null,
          container: null,
          startedAt: null,
        },
        {
          pid: 2,
          memMiB: 2048,
          runId: runs[1]?.id,
          user: null,
          command: null,
          container: null,
          startedAt: null,
        },
      ],
    },
  ],
  gpuError: null,
  cpu: { count: 16, load1: 0, busy: 2 },
  memory: { totalGB: 64, availableGB: 60 },
  disk: { path: "/synthetic", totalGB: 1000, freeGB: 900 },
});
for (const gpu of resources.gpus) gpu.scheduling = gpuCapacity(gpu, leases);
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
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/ledger")
    return route.fulfill({
      json: {
        resources,
        leases,
        queued: waiting.map((run) => ({ runId: run.id, reason: run.reason })),
        nodes: [],
      },
    });
  if (path === "/api/v1/runs/check") {
    preflights.push(route.request().postDataJSON());
    return route.fulfill({
      json: { checks: [{ name: "fixture", ok: false, detail: "Synthetic stop before creation" }] },
    });
  }
  if (path === "/api/v1/runs") {
    if (route.request().method() === "POST") writes++;
    else return route.fulfill({ json: { runs: [...runs, ...waiting], next: null } });
  }
  if (path.startsWith("/api/v1/runs/submissions/")) return route.fulfill({ json: { run: null } });
  if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  unexpected.push(`${route.request().method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/resources`);
  const gpu = page.locator(".gpu");
  await gpu.getByText("shared", { exact: true }).waitFor();
  for (const run of runs)
    await gpu
      .locator(".gpu-lease-holders")
      .getByRole("link", { name: run.spec.name, exact: true })
      .waitFor();
  await gpu.getByText("12.7 GiB schedulable", { exact: true }).waitFor();
  assert.equal(await gpu.getByText("4.0 GiB reserved", { exact: false }).count(), 2);
  checks.push(
    "One GPU displays both shared lease owners and the production capacity projection without double-charging measured use",
  );
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await gpu.scrollIntoViewIfNeeded();
    assert(
      await page
        .locator(".page")
        .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
    );
    await page.screenshot({ path: join(output, `resources-mobile-${theme}.png`), fullPage: true });
  }
  checks.push("Shared GPU capacity and all holders fit mobile layouts in both themes");
  const queue = page.getByRole("region", { name: "Queued resource requests", exact: true });
  await queue.getByText("Capacity protected · synthetic", { exact: true }).waitFor();
  assert.equal(
    await queue
      .getByRole("link", { name: "Waiting for Large queued experiment · synthetic", exact: true })
      .getAttribute("href"),
    "/runs/protected-head",
  );
  await queue.focus();
  await page.keyboard.press("ArrowRight");
  await page.waitForFunction(() => {
    const region = document.querySelector('[aria-label="Queued resource requests"]');
    return region && region.scrollLeft > 0;
  });
  assert(
    await page
      .locator(".page")
      .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
  );
  await page.screenshot({ path: join(output, "queue-mobile.png") });
  checks.push(
    "Queued requests show protection and the owning Run link; the mobile table scrolls by keyboard without widening the page",
  );
  await page.goto(`http://127.0.0.1:${address.port}/evolution?tab=environments`);
  await page.getByRole("button", { name: "New environment", exact: true }).click();
  await page.getByText("Resources and networking", { exact: true }).click();
  await page.getByRole("spinbutton", { name: "GPUs", exact: true }).fill("1");
  const mode = page.getByLabel("GPU allocation", { exact: true });
  assert.equal(await mode.inputValue(), "exclusive");
  await mode.selectOption("shared");
  await page
    .getByRole("spinbutton", { name: "Peak GPU memory per card (GiB)", exact: true })
    .fill("8.5");
  await page.reload();
  await page.getByRole("button", { name: "New environment", exact: true }).click();
  await page.getByText("Resources and networking", { exact: true }).click();
  assert.equal(await mode.inputValue(), "shared");
  assert.equal(
    await page
      .getByRole("spinbutton", { name: "Peak GPU memory per card (GiB)", exact: true })
      .inputValue(),
    "8.5",
  );
  await page.getByRole("button", { name: "Create environment", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Resolve the failed checks" }).first().waitFor();
  assert.equal(preflights.length, 1);
  assert.equal(preflights[0]?.resources?.gpuReservationGB, 8.5);
  assert.equal(writes, 0);
  checks.push(
    "Explicit per-card shared budgets survive refresh and reach the existing preflight unchanged; failed checks prevent creation",
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        evidence:
          "real Chromium, synthetic API/GPU telemetry, production capacity projection; no Docker/model",
        checks,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ output, checks }));
} catch (error) {
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`GPU memory browser failed: ${output}`);
  throw error;
} finally {
  await browser.close();
  await server.close();
}
