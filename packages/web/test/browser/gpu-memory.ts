// Real Chromium; synthetic API and GPU telemetry, production capacity projection. No GPU/Docker/model.
import assert from "node:assert/strict";
import { mkdtemp, mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import {
  BenchResources,
  Lease,
  NodeResources,
  NodeStatus,
  ResourceRequest,
  Run,
  RunPlacement,
  type RunSpecInput,
} from "../../../orbit/src/contracts/index.ts";
import {
  cpuCapacity,
  hostProtection,
  memoryCapacity,
} from "../../../orbit/src/resources/allocate.ts";
import { gpuCapacity } from "../../../orbit/src/resources/gpu-capacity.ts";
import { conversationRun } from "../fixtures/conversation.ts";
import { installRunStream, sendRunEvent } from "../fixtures/run-stream.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-gpu-memory-browser-"));
const checks: string[] = [];
const errors: string[] = [];
const browserFailures: string[] = [];
const unexpected: string[] = [];
const preflights: RunSpecInput[] = [];
const previews: RunPlacement[] = [];
const assignments: RunPlacement[] = [];
const previewGate = Promise.withResolvers<void>();
const initialPreviews = Promise.withResolvers<void>();
let staleReads = 0;
let legacyAvailable = false;
let rejectAssignment = false;
let writes = 0;
let failLedger = true;
let ledgerReads = 0;
let ledgerGate: Promise<void> | null = null;
const registrationGate = Promise.withResolvers<void>();
let ledgerSeen = () => {};
let failRunDetails = false;
let runDetailsGate: Promise<void> | null = null;
let workerHistory: Run[] | undefined;
let runPages = 0;
let assignmentReads = 0;
const placementEntered = Promise.withResolvers<void>();
const placementRelease = Promise.withResolvers<void>();
const runs = ["a", "b"].map((suffix) => {
  const base = conversationRun(`shared-${suffix}`);
  return Run.parse({
    ...base,
    state: "running",
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...base.spec,
      name: `Shared GPU task ${suffix.toUpperCase()}${suffix === "b" ? ` ${"long-identifier".repeat(10)}` : ""}`,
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
const serviceBase = conversationRun("service-gpu");
waiting.push(
  Run.parse({
    ...serviceBase,
    state: "queued",
    startedAt: null,
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...serviceBase.spec,
      name: "Service GPU experiment",
      resources: { cpus: 1, memGB: 1, gpus: 0 },
      services: [
        {
          name: "policy-server",
          image: "fixture",
          role: "policy",
          gpus: 1,
          gpuReservationGB: 6,
          gpuMemGB: 16,
          gpuModels: ["Synthetic"],
          cpus: 3,
          memGB: 7,
        },
        { name: "monitor", image: "fixture", gpusOf: "policy", gpuReservationGB: 2 },
      ],
    },
    reason: "waiting for GPU capacity",
  }),
);
const batch = Array.from({ length: 23 }, (_, index) => {
  const number = String(index + 1).padStart(2, "0");
  const base = conversationRun(`batch-${number}`);
  return Run.parse({
    ...base,
    state: "queued",
    startedAt: null,
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...base.spec,
      name: `Batch experiment ${number}`,
      group: "bulk-round21",
      ...(index === 0 ? { manual: true, resources: { gpus: 2 } } : {}),
    },
    ...(index === 0 ? { placement: { mode: "manual" } } : {}),
    reason: index === 22 ? "waiting for special device" : "waiting for CPUs",
  });
});
let visibleBatch = batch;
const arrival = Run.parse({
  ...batch[0],
  id: "arrived-during-outage",
  spec: { image: "fixture", command: ["true"], manual: true, name: "New manual evaluation" },
});
const remotePending = Run.parse({
  ...conversationRun("remote-pending"),
  remote: true,
  node: "worker-shared",
  state: "starting",
  startedAt: null,
  endedAt: null,
  cleanup: "pending",
  reason: null,
  spec: {
    image: "fixture",
    command: ["true"],
    name: "Remote preparation",
    resources: { cpus: 1, memGB: 1 },
  },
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
for (const [index, lease] of leases.entries()) {
  const role = lease.roles[0];
  if (!role) throw new Error("Missing fixture role");
  role.devices = [{ class: "kvm", count: 1, paths: ["/dev/kvm"] }];
  if (index === 0)
    role.devices.push(
      { class: "serial", count: 1, paths: ["/dev/ttyUSB0"] },
      { class: "robot:arm", count: 1, paths: [] },
    );
  else role.devices.push({ class: "net-tun", count: 1, paths: ["/dev/net/tun"] });
}
const resources = NodeResources.parse({
  node: "synthetic",
  devices: [
    { class: "kvm", count: 1, shared: true, paths: ["/dev/kvm"] },
    { class: "net-tun", count: 0, shared: true, detail: "Synthetic device permission denied" },
    { class: "serial", count: 2, paths: ["/dev/ttyUSB0", "/dev/ttyUSB1"] },
    { class: "robot:arm", count: 2, exclusive: true },
  ],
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
          command: "python policy.py",
          container: "orbit-shared-a-policy",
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
  cpu: { count: 16, load1: 9, busy: 9, usedByRunCpus: { "shared-a": 0 } },
  memory: { totalGB: 64, availableGB: 3, usedByRunGB: { "shared-a": 0.5, "shared-b": 0.25 } },
  disk: { path: "/synthetic", totalGB: 1000, freeGB: 900 },
});
for (const gpu of resources.gpus) gpu.scheduling = gpuCapacity(gpu, leases);
resources.cpu.scheduling = cpuCapacity(resources.cpu, leases);
resources.memory.scheduling = memoryCapacity(resources.memory, leases);
resources.admission = {
  starting: 4,
  maxStarting: 4,
  reason: hostProtection(resources, 4, 4),
  maxConcurrentDockerRuns: 6,
  activeDockerRuns: 5,
  adaptive: {
    limit: 6,
    initial: 4,
    ceiling: 16,
    step: 2,
    windowSec: 120,
    last: {
      at: resources.probedAt,
      elapsedMs: 120000,
      from: 4,
      to: 6,
      reason: "grow",
      backlogged: true,
      activeDockerRuns: 4,
      validTrials: 0,
      invalidTrials: 0,
      completedRuns: 3,
      metric: "runs",
      ratePerMinute: 1.5,
      ooms: 0,
      cpuPct: 42,
      memoryAvailablePct: 45,
      waiting: 0,
      latencyMs: 210,
    },
  },
};
const legacyResources = structuredClone(resources);
delete legacyResources.admission;
delete legacyResources.cpu.scheduling;
delete legacyResources.cpu.usedByRunCpus;
delete legacyResources.memory.scheduling;
delete legacyResources.memory.usedByRunGB;
delete legacyResources.gpuSharingVersion;
for (const gpu of legacyResources.gpus) {
  delete gpu.scheduling;
  delete gpu.memoryReliable;
}
const partialResources = structuredClone(resources);
const unknownGpu = structuredClone(resources.gpus[0]);
assert(unknownGpu);
unknownGpu.uuid = "GPU-unknown";
unknownGpu.index = 1;
unknownGpu.memoryReliable = false;
unknownGpu.memUsedMiB = 0;
unknownGpu.externalMemMiB = 0;
unknownGpu.processes = [];
unknownGpu.utilPct = null;
unknownGpu.available = false;
delete unknownGpu.scheduling;
partialResources.gpus.push(unknownGpu);
const nodes = [
  ["worker-shared", true, resources],
  ["worker-offline", false, resources],
  ["worker-legacy", true, legacyResources],
  ["worker-partial", true, partialResources],
  ["worker-new", false, null],
].map(([name, online, resource]) =>
  NodeStatus.parse({
    name,
    online,
    url: `http://${name}.invalid:7717`,
    lastSeen: resource ? resources.probedAt : null,
    error: name === "worker-offline" ? "Synthetic worker unreachable" : null,
    info: resource
      ? {
          name,
          version: "fixture",
          protocol: 2,
          resources: resource,
          leases,
          queued: 2,
          datasets: ["synthetic-dataset"],
          profiles: [],
        }
      : null,
  }),
);
await using cache = await mkdtempDisposable(join(tmpdir(), "orbit-gpu-memory-vite-"));
const server = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  cacheDir: cache.path,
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
await page.addInitScript(installRunStream);
await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
page.setDefaultTimeout(15000);
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") browserFailures.push(message.text());
});
page.on("requestfailed", (request) =>
  browserFailures.push(`${request.url()}: ${request.failure()?.errorText}`),
);
await page.route("**/api/v1/**", async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path === `/api/v1/runs/${arrival.id}`) {
    assert.equal(route.request().method(), "GET");
    assignmentReads++;
    return route.fulfill({ json: arrival });
  }
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
  if (path === "/api/v1/cluster/nodes") {
    assert.equal(route.request().method(), "POST");
    const input = route.request().postDataJSON();
    if (input.host === "offline")
      return route.fulfill({ status: 400, json: { error: "Synthetic SSH connection error" } });
    assert.equal(input.host, "ssh-fixture");
    const existing = nodes.find((node) => node.name === input.host);
    if (existing) {
      assert.equal(typeof input.observeOnly, "boolean");
      existing.mode = input.observeOnly ? "observe" : "execute";
      existing.observeOnly = input.observeOnly;
      existing.error = null;
      return route.fulfill({ json: existing });
    }
    assert.equal(input.observeOnly, true);
    const base = nodes[0];
    assert(base?.info);
    const observer = {
      ...structuredClone(base),
      name: "ssh-fixture",
      url: "ssh://ssh-fixture",
      mode: "observe" as const,
      observeOnly: true,
      error: "Docker unavailable",
    };
    assert(observer.info);
    observer.info.resources.disk.freeInodes = 0;
    nodes.push(observer);
    failLedger = true;
    ledgerGate = registrationGate.promise;
    return route.fulfill({ json: observer });
  }
  if (path === "/api/v1/ledger") {
    ledgerReads++;
    ledgerSeen();
    if (ledgerGate) await ledgerGate;
    if (failLedger)
      return route.fulfill({
        status: 503,
        json: { error: "Synthetic resource probe unavailable" },
      });
    return route.fulfill({
      json: {
        resources,
        leases,
        queued: [
          ...waiting.map((run) => ({ runId: run.id, reason: run.reason })),
          { runId: "run-not-loaded", reason: "waiting for resource details" },
          ...visibleBatch.map((run) => ({ runId: run.id, reason: run.reason })),
        ],
        nodes,
      },
    });
  }
  const placement = path.match(/^\/api\/v1\/runs\/([^/]+)\/placement(\/check)?$/);
  if (placement) {
    const run = [...waiting, ...batch].find((item) => item.id === placement[1]);
    assert(run);
    const target = RunPlacement.parse(route.request().postDataJSON());
    if (placement[2]) {
      assert.equal(route.request().method(), "POST");
      if (run.id === "protected-head") {
        if (++staleReads === 3) initialPreviews.resolve();
        await previewGate.promise;
        return route.fulfill({ json: { status: "blocked", reason: "Stale result" } });
      }
      previews.push(target);
      if (
        target.mode === "target" &&
        target.node === "worker-legacy" &&
        (!target.gpuIds || !legacyAvailable)
      )
        return route.fulfill({ json: { status: "blocked", reason: "No shared scheduling" } });
      if (target.mode === "target" && target.node === "worker-shared")
        return route.fulfill({ json: { status: "wait", reason: "Waiting for GPU memory" } });
      return route.fulfill({ json: { status: "ready", reason: "Synthetic preview" } });
    }
    assert.equal(route.request().method(), "PUT");
    if (rejectAssignment)
      return route.fulfill({
        status: 409,
        json: { error: "Assignment changed during validation" },
      });
    assignments.push(target);
    if (run.id === arrival.id) {
      placementEntered.resolve();
      await placementRelease.promise;
    }
    run.placement = target;
    return route.fulfill({ json: run });
  }
  if (path === "/api/v1/runs/check") {
    preflights.push(route.request().postDataJSON());
    return route.fulfill({
      json: { checks: [{ name: "fixture", ok: false, detail: "Synthetic stop before creation" }] },
    });
  }
  if (path === "/api/v1/runs") {
    if (route.request().method() === "POST") writes++;
    else {
      runPages++;
      if (workerHistory && !new URL(route.request().url()).searchParams.has("before")) {
        return route.fulfill({
          json: {
            runs: workerHistory.slice(0, 1000),
            next: { id: remotePending.id, createdAt: remotePending.createdAt },
          },
        });
      }
      if (runDetailsGate) await runDetailsGate;
      if (failRunDetails)
        return route.fulfill({ status: 503, json: { error: "Synthetic Run details unavailable" } });
      return route.fulfill({
        json: {
          runs: workerHistory?.slice(1000) ?? [...runs, ...waiting, ...batch, remotePending],
          next: null,
        },
      });
    }
  }
  if (path.startsWith("/api/v1/runs/submissions/")) return route.fulfill({ json: { run: null } });
  if (path === "/api/v1/auth") return route.fulfill({ json: { profiles: [] } });
  if (path === "/api/v1/folders") return route.fulfill({ json: { folders: [] } });
  unexpected.push(`${route.request().method()} ${path}`);
  return route.fulfill({ status: 404, json: { error: "Unexpected synthetic request" } });
});
try {
  await page.goto(`http://127.0.0.1:${address.port}/resources`);
  await page.getByRole("heading", { name: "Could not read resources", exact: true }).waitFor();
  assert.equal(await page.locator(".gpu").count(), 0);
  failLedger = false;
  await page.getByRole("button", { name: "Retry resources", exact: true }).click();
  await page.getByLabel("Node", { exact: true }).selectOption("worker-shared");
  await page.getByRole("heading", { name: "Resources · worker-shared", exact: true }).waitFor();
  const removedIndex = nodes.findIndex((node) => node.name === "worker-shared");
  const removed = nodes.splice(removedIndex, 1)[0];
  assert(removed);
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await page.getByRole("heading", { name: "No report for worker-shared", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("node"), "worker-shared");
  assert.equal(await page.locator(".gpu").count(), 0);
  assert.equal(await page.getByRole("region", { name: "CPU scheduling", exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Node", { exact: true }).inputValue(), "worker-shared");
  failLedger = true;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  const missingRefreshError = page
    .getByRole("alert")
    .filter({ hasText: "Resource refresh failed." });
  await missingRefreshError.waitFor();
  assert.equal(await page.locator(".gpu").count(), 0);
  nodes.splice(removedIndex, 0, removed);
  failLedger = false;
  await missingRefreshError.getByRole("button", { name: "Retry resources", exact: true }).click();
  await page.getByText("Our runs starting or queued on worker-shared", { exact: false }).waitFor();
  await page.locator(".gpu").getByText("shared", { exact: true }).waitFor();
  checks.push(
    "A selected worker disappearing from a report preserves its URL and shows missing-node feedback without local GPU/CPU data; failed refresh and later recovery keep the requested node",
  );
  const remoteGate = Promise.withResolvers<void>();
  runDetailsGate = remoteGate.promise;
  workerHistory = [
    ...Array.from({ length: 999 }, (_, i) => conversationRun(`zz-${999 - i}`)),
    remotePending,
    ...Array.from({ length: 12 }, (_, i) => ({
      ...remotePending,
      id: `remote-${String(12 - i).padStart(2, "0")}`,
    })),
  ];
  await page.goto(`http://127.0.0.1:${address.port}/resources?node=worker-shared&queue_page=2`);
  const remoteQueue = page.getByRole("region", { name: "Queued resource requests" });
  await remoteQueue.getByText("Loading run details for this queue").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("queue_page"), "2");
  assert.equal(await remoteQueue.locator(".queue-entry").count(), 0);
  failRunDetails = true;
  remoteGate.resolve();
  runDetailsGate = null;
  const retryRemote = page.getByRole("button", { name: "Retry run details", exact: true });
  await retryRemote.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("queue_page"), "2");
  failRunDetails = false;
  await retryRemote.click();
  await remoteQueue.getByText("Page 2 of 2").waitFor();
  assert.equal(await remoteQueue.locator(".queue-entry").count(), 3);
  await remoteQueue.locator('a[href="/runs/remote-01"]').waitFor();
  workerHistory = undefined;
  await sendRunEvent(page, "error");
  await sendRunEvent(page, "open");
  await remoteQueue.getByText("1 of 1 starting or queued runs · showing 1–1").waitFor();
  await page.waitForFunction(() => !new URLSearchParams(location.search).has("queue_page"));
  checks.push(
    "A worker queue retains its requested page through partial Run history, failure and retry; reconnect clamps only after the shorter history loads",
  );
  const missingName = "removed-worker-with-a-long-name-for-mobile";
  await page.goto(
    `http://127.0.0.1:${address.port}/resources?node=${missingName}&queue=keep&queue_page=2`,
  );
  const missing = page.getByRole("heading", { name: `No report for ${missingName}`, exact: true });
  await missing.waitFor();
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 820 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await missing.scrollIntoViewIfNeeded();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `missing-node-${theme}.png`) });
  }
  await page.getByRole("button", { name: "Show local resources", exact: true }).click();
  await page.locator(".gpu").getByText("shared", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("node"), "synthetic");
  for (const key of ["queue", "queue_page"]) assert(!new URL(page.url()).searchParams.has(key));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`http://127.0.0.1:${address.port}/resources?node=synthetic`);
  await page.locator(".gpu").getByText("shared", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Show local resources", exact: true }).count(),
    0,
  );
  await page.goto(`http://127.0.0.1:${address.port}/resources`);
  checks.push(
    "Unknown node links are explicit in both 320px themes. Choosing local resources opens the local node and clears queue filters.",
  );
  const gpu = page.locator(".gpu");
  await gpu.getByText("shared", { exact: true }).waitFor();
  for (const run of runs)
    await gpu
      .locator(".gpu-lease-holders")
      .getByRole("link", { name: run.spec.name, exact: true })
      .waitFor();
  await gpu.getByText("12.7 GiB schedulable", { exact: true }).waitFor();
  assert.equal(await gpu.getByText("4.0 GiB reserved", { exact: false }).count(), 2);
  checks.push("Initial resource failure has a retry action and recovers without navigating away");
  checks.push(
    "One GPU displays both shared lease owners and the production capacity projection without double-charging measured use",
  );
  assert.deepEqual(
    await gpu
      .locator(".gpu-capacity-breakdown")
      .evaluate((element) =>
        Object.fromEntries(
          Array.from(element.querySelectorAll("dt"), (term) => [
            term.textContent,
            term.nextElementSibling?.textContent,
          ]),
        ),
      ),
    { "Measured use": "8.0 GiB", "Reserved ahead": "2.0 GiB", Headroom: "1.2 GiB" },
  );
  const guide = page.locator(".gpu-request-guide");
  await guide.locator("summary").focus();
  await page.keyboard.press("Enter");
  await guide
    .getByText("Example only: 1 GPU with an 8 GiB reservation per card.", { exact: true })
    .waitFor();
  for (const format of ["cli", "benchmark", "run"]) {
    await guide.getByLabel("Example format", { exact: true }).selectOption(format);
    const contents = await guide.locator("pre").innerText();
    await guide.getByRole("button", { name: "GPU sharing example", exact: true }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), contents);
    if (format === "benchmark") {
      const resources = BenchResources.parse(JSON.parse(contents));
      assert.equal(resources.default?.gpuReservationGB, 8);
      assert.equal(resources.default?.gpus, 1);
    } else if (format === "run") {
      const resources = ResourceRequest.parse(JSON.parse(contents).resources);
      assert.equal(resources.gpuReservationGB, 8);
      assert.equal(resources.gpus, 1);
    } else assert.match(contents, /orbit run --check .*--gpus 1 --gpu-reserve 8/);
  }
  await guide.getByLabel("Example format", { exact: true }).selectOption("cli");
  for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    const code = guide.locator("pre");
    await code.evaluate((element) => {
      element.scrollLeft = 0;
    });
    await code.focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(180);
    assert(await code.evaluate((element) => element.scrollLeft > 0));
    assert(await guide.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await guide.screenshot({ path: join(output, `sharing-guide-${theme}.png`) });
  }
  assert.equal(writes, 0);
  assert.equal(preflights.length, 0);
  await guide.locator("summary").click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  checks.push(
    "Shared capacity separates measured use from reserved-ahead memory; copied request examples validate against production schemas and never submit; keyboard and 320px themes checked",
  );
  const serviceProcess = gpu.locator(".gpuproc").filter({ hasText: "python policy.py" });
  await serviceProcess.getByText(/orbit-shared-a-policy/).waitFor();
  const serviceOwner = serviceProcess.getByRole("link", { name: runs[0]?.spec.name, exact: true });
  assert.equal(await serviceOwner.getAttribute("href"), "/runs/shared-a");
  checks.push(
    "GPU service process shows its container and links to the parent Run alongside the shared reservation",
  );
  const devices = page.getByRole("region", { name: "Device availability", exact: true });
  const sharedDevice = devices.getByRole("row").filter({ hasText: "kvm" });
  await sharedDevice.getByText("Shared access", { exact: true }).waitFor();
  await sharedDevice.getByText("1 node present", { exact: true }).waitFor();
  assert.equal(await sharedDevice.getByRole("link").count(), 2);
  assert.equal(await sharedDevice.getByText("main · 1 requested", { exact: true }).count(), 2);
  const missingDevice = devices.getByRole("row").filter({ hasText: "net-tun" });
  await missingDevice.getByText("Unavailable", { exact: true }).waitFor();
  await missingDevice.getByText("0 nodes present", { exact: true }).waitFor();
  await missingDevice.getByText("Synthetic device permission denied", { exact: true }).waitFor();
  assert.equal(await missingDevice.getByRole("link").count(), 1);
  await devices
    .getByRole("row")
    .filter({ hasText: "serial" })
    .getByText("1 / 2", { exact: true })
    .waitFor();
  await devices
    .getByRole("row")
    .filter({ hasText: "robot:arm" })
    .getByText("0 / 2", { exact: true })
    .waitFor();
  await devices.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "devices-desktop.png") });
  checks.push(
    "Shared devices remain available with two users, absent shared devices show their error, and exclusive capacity remains consumed",
  );
  const queue = page.getByRole("region", { name: "Queued resource requests", exact: true });
  const active = page.getByRole("region", { name: "Active resource leases", exact: true });
  await queue.getByText("Capacity protected · synthetic", { exact: true }).waitFor();
  const blockingLink = queue.getByRole("link", {
    name: "Waiting for Large queued experiment · synthetic",
    exact: true,
  });
  assert.equal(await blockingLink.getAttribute("href"), "/runs/protected-head");
  assert.equal(await queue.getByText("Run details unavailable", { exact: true }).count(), 2);
  const service = queue.locator("li").filter({ hasText: "Service GPU experiment" });
  await service.getByText("Service policy-server · policy", { exact: true }).waitFor();
  await service.getByText("3 CPU · 7 GB RAM", { exact: true }).waitFor();
  await service
    .getByText("1 GPU · 6 GiB shared/card · minimum card 16 GiB", { exact: true })
    .waitFor();
  await service.getByText("Uses policy GPUs · +2 GiB/card budget", { exact: true }).waitFor();
  assert.equal(await service.getByText("1 CPU · 1 GB RAM", { exact: true }).count(), 2);
  checks.push(
    "Queue shows main/service requests and additional shared-consumer budgets; missing Run details remain explicit",
  );
  const cpu = page.getByRole("region", { name: "CPU scheduling", exact: true });
  await cpu.getByText("6.00", { exact: true }).waitFor();
  await cpu.getByText("8.00", { exact: true }).waitFor();
  await cpu.getByText(/Recent CPU readings for 1\/2 active runs/).waitFor();
  await cpu.getByText(/Missing readings stay unattributed/).waitFor();
  checks.push(
    "CPU admission retains idle warm budgets and external/unattributed use; missing samples remain explicit",
  );
  const memory = page.getByRole("region", { name: "RAM scheduling", exact: true });
  await memory.getByText("1.75 GB", { exact: true }).waitFor();
  await memory.getByText("3.0 GB", { exact: true }).waitFor();
  await memory.getByText("1.25 GB", { exact: true }).waitFor();
  checks.push(
    "RAM admission shows system availability separately from existing unobserved reservations, using the production capacity calculation",
  );
  const startup = page.getByRole("region", { name: "Startup capacity", exact: true });
  await startup.getByText("4 / 4 starting", { exact: true }).waitFor();
  await startup.getByText("New starts are waiting", { exact: true }).waitFor();
  await startup.getByText(/at most 4 start at once/).waitFor();
  await startup.getByText("Docker Runs: 5 / 6 active", { exact: false }).waitFor();
  await startup.getByText("Adaptive Docker limit 6 · Ceiling 16").waitFor();
  await startup.getByText("4 → 6 · grow").waitFor();
  await startup.getByText("Backlogged · 1.50 successful runs/min").waitFor();
  await startup.getByText("Inference waiting 0 · Latency 210 ms").waitFor();
  checks.push(
    "Resources distinguish the startup gate from adaptive Docker limits, last window throughput and inference signals",
  );
  const search = queue.getByRole("searchbox", { name: "Find a waiting run", exact: true });
  assert.equal(await queue.locator("li.queue-entry").count(), 10);
  await queue.getByRole("button", { name: "Next queued runs", exact: true }).click();
  await queue.getByText("Page 2 of 3", { exact: true }).waitFor();
  assert.equal(await queue.locator(".queue-position").first().textContent(), "11");
  await search.fill(" bAtCh ExPeriment 23 ");
  await queue.getByText("1 of 27 queued runs · showing 1–1", { exact: true }).waitFor();
  assert.equal(await queue.locator(".queue-position").first().textContent(), "27");
  await queue.screenshot({ path: join(output, "queue-search.png") });
  await page.reload();
  await queue.getByText("1 of 27 queued runs · showing 1–1", { exact: true }).waitFor();
  assert.equal(await search.inputValue(), " bAtCh ExPeriment 23 ");
  await search.fill("bulk-round21");
  await queue.getByText("23 of 27 queued runs · showing 1–10", { exact: true }).waitFor();
  assert.equal(await queue.locator(".queue-position").first().textContent(), "5");
  await queue.getByRole("button", { name: "Next queued runs", exact: true }).click();
  await queue.getByRole("button", { name: "Next queued runs", exact: true }).click();
  await queue.getByText("Page 3 of 3", { exact: true }).waitFor();
  const gate = Promise.withResolvers<void>();
  runDetailsGate = gate.promise;
  await page.reload({ waitUntil: "domcontentloaded" });
  await queue.getByText("Loading run details for this search", { exact: true }).waitFor();
  await page
    .getByRole("article", { name: "worker-shared", exact: true })
    .locator("dl > div")
    .filter({ hasText: "Runs from this daemon" })
    .getByText("Unknown", { exact: true })
    .waitFor();
  assert.equal(new URL(page.url()).searchParams.get("queue_page"), "3");
  runDetailsGate = null;
  gate.resolve();
  await queue.getByText("Page 3 of 3", { exact: true }).waitFor();
  assert.equal(await queue.locator(".queue-position").first().textContent(), "25");
  failRunDetails = true;
  await page.reload();
  const detailsError = page
    .getByRole("alert")
    .filter({ hasText: "Run details could not be loaded." });
  await detailsError.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("queue_page"), "3");
  assert.equal(
    await queue.getByText("No waiting runs match this search.", { exact: true }).count(),
    0,
  );
  failRunDetails = false;
  await detailsError.getByRole("button", { name: "Retry run details", exact: true }).click();
  await detailsError.waitFor({ state: "hidden" });
  await queue.getByText("Page 3 of 3", { exact: true }).waitFor();
  checks.push(
    "Saved filtered pages survive delayed or failed Run-detail reads; retry uses the existing synchronized Run store and preserves original queue positions",
  );
  await search.fill("special device");
  await queue.getByRole("link", { name: "Batch experiment 23", exact: true }).waitFor();
  await search.fill("no such waiting task");
  await queue.getByText("No waiting runs match this search.", { exact: true }).waitFor();
  await queue.getByRole("button", { name: "Clear queue search", exact: true }).click();
  await queue.getByRole("button", { name: "Next queued runs", exact: true }).click();
  await queue.getByRole("button", { name: "Next queued runs", exact: true }).click();
  await queue.getByText("Page 3 of 3", { exact: true }).waitFor();
  visibleBatch = batch.slice(0, 7);
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await queue.getByText("Page 2 of 2", { exact: true }).waitFor();
  assert.equal(await queue.locator("li.queue-entry").count(), 1);
  await page.waitForFunction(() => new URLSearchParams(location.search).get("queue_page") === "2");
  visibleBatch = batch;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await queue.getByText("Page 2 of 3", { exact: true }).waitFor();
  await queue.getByRole("button", { name: "Previous queued runs", exact: true }).click();
  await queue.getByText("Page 1 of 3", { exact: true }).waitFor();
  checks.push(
    "Long queues are paged in original order; URL-backed name/group/reason search survives reload and live removals clamp pages without jumping back when jobs arrive",
  );
  const workers = page.getByRole("region", { name: "Servers", exact: true });
  const expectActive = (name: string, count: number) =>
    workers
      .getByRole("article", { name, exact: true })
      .locator("dl > div")
      .filter({ hasText: "Runs from this daemon" })
      .getByText(String(count), { exact: true })
      .waitFor();
  await expectActive("synthetic", 2);
  await expectActive("worker-shared", 1);
  const extra = { ...remotePending, id: "extra-worker-run", remote: false, node: "" };
  await sendRunEvent(page, "run", extra);
  await expectActive("synthetic", 3);
  await sendRunEvent(page, "run", { ...extra, remote: true, node: "synthetic" });
  await expectActive("synthetic", 2);
  await sendRunEvent(page, "run", { ...extra, remote: true, node: "worker-shared" });
  await expectActive("worker-shared", 2);
  await sendRunEvent(page, "run", {
    ...conversationRun(extra.id),
    remote: true,
    node: "worker-shared",
  });
  await expectActive("worker-shared", 1);
  await sendRunEvent(page, "deleted", { ids: [extra.id] });
  checks.push(
    "Active counts follow starting and running updates. Local Runs need no node label, and remote records never contribute to the local total",
  );
  await workers
    .getByRole("article", { name: "worker-shared", exact: true })
    .getByText("12.7 GiB available for sharing", { exact: true })
    .waitFor();
  await workers
    .getByRole("article", { name: "worker-offline", exact: true })
    .getByText(/current capacity unknown/)
    .waitFor();
  await workers
    .getByRole("article", { name: "worker-legacy", exact: true })
    .getByText("Shared scheduling unsupported by this report", { exact: true })
    .waitFor();
  await workers
    .getByRole("article", { name: "worker-partial", exact: true })
    .getByText("· 1/2 GPUs measured", { exact: true })
    .waitFor();
  await workers
    .getByRole("article", { name: "worker-new", exact: true })
    .getByText("No resource report yet", { exact: true })
    .waitFor();
  await workers.screenshot({ path: join(output, "worker-reports-desktop.png") });
  await search.fill("batch-23");
  await workers.getByRole("article", { name: "synthetic" }).getByText("Local").waitFor();
  await workers.getByRole("button", { name: "Add SSH server" }).click();
  const host = workers.getByRole("textbox", { name: "SSH host" });
  assert(await host.evaluate((el) => el === document.activeElement));
  await host.fill("WORKER-SHARED");
  assert(await workers.getByRole("button", { name: "Add server", exact: true }).isDisabled());
  await workers.getByText(/Already registered/).waitFor();
  await host.press("Escape");
  await workers.getByRole("button", { name: "Add SSH server" }).click();
  await host.fill("user@host");
  await host.press("Enter");
  await workers.getByRole("alert").filter({ hasText: "Use an SSH alias" }).waitFor();
  await host.fill("offline");
  await host.press("Enter");
  await workers.getByRole("alert").filter({ hasText: "Synthetic SSH connection error" }).waitFor();
  await host.fill(" ssh-fixture ");
  await workers.getByRole("checkbox", { name: /Observe only/ }).check();
  await workers.getByRole("button", { name: "Add server", exact: true }).click();
  const register = workers.getByRole("button", { name: "Add SSH server" });
  await workers.getByText("Refreshing server list…").waitFor();
  await register.press("Enter");
  await host.fill("ssh-fixture");
  const addServer = workers.getByRole("button", { name: "Add server", exact: true });
  assert(await addServer.isDisabled());
  ledgerGate = null;
  registrationGate.resolve();
  const retryServers = page.getByRole("button", { name: "Retry resources", exact: true });
  await retryServers.waitFor();
  await workers.getByText("Refresh resources before changing servers.").waitFor();
  assert(await addServer.isDisabled());
  await host.press("Enter");
  assert.equal(await host.inputValue(), "ssh-fixture");
  const viewport = page.viewportSize();
  assert(viewport);
  await page.setViewportSize({ width: 320, height: 820 });
  assert(await workers.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  await page.setViewportSize(viewport);
  failLedger = false;
  await retryServers.click();
  const observer = workers.getByRole("article", { name: "ssh-fixture" });
  await observer.getByText("Observe only").waitFor();
  assert.equal(await host.inputValue(), "ssh-fixture");
  assert(await addServer.isDisabled());
  await workers.getByText(/Already registered/).waitFor();
  const registered = nodes.find((node) => node.name === "ssh-fixture");
  assert(registered);
  const feedback = workers.locator(".server-actions [role=status]");
  await feedback.filter({ hasText: "ssh-fixture · Observe only" }).waitFor();
  registered.online = false;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await observer.getByText("Offline", { exact: true }).waitFor();
  assert.match(await feedback.innerText(), /ssh-fixture · Offline/);
  registered.online = true;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await feedback.filter({ hasText: "ssh-fixture · Observe only" }).waitFor();
  await host.press("Escape");
  assert.equal(registered.observeOnly, true);
  checks.push(
    "An added observer cannot be overwritten while the node list refreshes or fails, and registration feedback tracks outages and recovery",
  );
  await observer.getByText("Docker unavailable").waitFor();
  await observer.getByText("Disk free").waitFor();
  await observer.getByText(/no free inodes/i).waitFor();
  await observer.getByText("RAM free").waitFor();
  await observer.getByText("CPUs in use").waitFor();
  await observer.getByText(/2 processes/).waitFor();
  await observer.getByRole("button", { name: "Open ssh-fixture GPU #0" }).click();
  await gpu.locator(".gpuproc").filter({ hasText: "python policy.py" }).waitFor();
  assert.equal(new URL(page.url()).hash, "#gpu-0");
  assert.equal(
    await page
      .locator("#leases, .gpu-request-guide, .gpu-capacity-breakdown, .resource-capacity-grid")
      .count(),
    0,
  );
  await page.getByText("Detected over SSH").waitFor();
  await page
    .locator("#capacity")
    .getByText(/no free inodes/i)
    .waitFor();
  const enable = page.getByRole("button", { name: "Enable execution" });
  await enable.click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  assert.equal(nodes.at(-1)?.observeOnly, true);
  await enable.click();
  failLedger = true;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await retryServers.waitFor();
  assert(await page.getByRole("button", { name: "Confirm change" }).isDisabled());
  failLedger = false;
  await retryServers.click();
  await page.getByRole("button", { name: "Confirm change" }).click();
  await page.getByRole("button", { name: "Switch to observe only" }).click();
  await page.getByRole("button", { name: "Confirm change" }).click();
  await enable.waitFor();
  assert.equal(nodes.at(-1)?.observeOnly, true);
  await page.getByLabel("Node", { exact: true }).selectOption("");
  await search.fill("batch-23");
  checks.push(
    "Local and remote summaries, SSH host errors and retry, observe-only details and GPU process navigation",
  );
  const openWorker = workers.getByRole("button", { name: "Open node worker-shared", exact: true });
  await openWorker.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("heading", { name: "Resources · worker-shared", exact: true }).waitFor();
  assert(!new URL(page.url()).searchParams.has("queue"));
  await page.getByText("Our runs starting or queued on worker-shared", { exact: false }).waitFor();
  await queue.getByText("Awaiting worker status", { exact: true }).waitFor();
  assert.equal(await queue.locator(".queue-position").count(), 0);
  const nodePicker = page.getByLabel("Node", { exact: true });
  await nodePicker.selectOption("worker-new");
  await page.getByRole("heading", { name: "No report from worker-new yet", exact: true }).waitFor();
  await nodePicker.selectOption("worker-legacy");
  await page
    .locator(".stat")
    .filter({ hasText: "Shared scheduling unavailable" })
    .getByText("Unavailable", { exact: true })
    .waitFor();
  await guide.locator("summary").click();
  await guide
    .getByText("This node's report does not support shared scheduling.", { exact: false })
    .waitFor();
  await guide.locator("summary").click();
  assert.equal(await memory.count(), 0);
  await cpu
    .getByText("CPU scheduling capacity not reported by this node.", { exact: true })
    .waitFor();
  await startup.getByText("Startup capacity not reported by this node.", { exact: true }).waitFor();
  assert.equal(await startup.getByText(/Adaptive Docker limit/).count(), 0);
  await nodePicker.selectOption("worker-partial");
  await page
    .locator(".stat")
    .filter({ hasText: "Shared GPU memory · 1/2 measured" })
    .getByText("1 known", { exact: true })
    .waitFor();
  const unknownTile = page.locator(".gpu").filter({ hasText: "GPU-unknown" });
  await unknownTile.getByText("unknown", { exact: true }).waitFor();
  await unknownTile.getByText("Unknown / 24 GiB", { exact: true }).waitFor();
  await unknownTile
    .getByText("GPU memory measurement unavailable; new placements wait.", { exact: true })
    .waitFor();
  assert.equal(await unknownTile.getByText("free", { exact: true }).count(), 0);
  assert.equal(await unknownTile.getByText("external use", { exact: true }).count(), 0);
  await page.setViewportSize({ width: 320, height: 820 });
  assert(await unknownTile.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  await unknownTile.scrollIntoViewIfNeeded();
  await page.screenshot({ path: join(output, "unknown-memory-320.png") });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const ownedCard = nodes.find((node) => node.name === "worker-partial")?.info?.resources.gpus[0];
  assert(ownedCard);
  ownedCard.memoryReliable = false;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  const ownedTile = page.locator(".gpu").filter({ hasText: "GPU-fixture" });
  await ownedTile.getByText("Unknown / 24 GiB", { exact: true }).waitFor();
  await ownedTile.getByText("shared", { exact: true }).waitFor();
  assert.equal(await ownedTile.locator(".gpu-lease-holders > div").count(), 2);
  await ownedTile.getByText("Measurement unavailable", { exact: true }).waitFor();
  assert.equal(await ownedTile.getByText(/GiB schedulable/).count(), 0);
  assert.equal(
    await ownedTile
      .locator(".gpu-capacity-breakdown dd")
      .filter({ hasText: /^Unknown$/ })
      .count(),
    2,
  );

  ownedCard.memoryReliable = true;
  checks.push(
    "Invalid GPU memory reports retain ownership and show unknown capacity without an idle bar or an invented external owner",
  );
  await nodePicker.selectOption("");
  await workers.waitFor();
  checks.push(
    "Worker summaries distinguish shared room, offline snapshots, old protocol reports and missing measurements; keyboard/node-picker navigation resets queue filters and does not label preparation as a worker queue position",
  );
  await page.locator(".page").evaluate((el) => {
    el.scrollTop = 0;
  });
  assert(
    await queue
      .locator(".queue-entry")
      .first()
      .evaluate(
        (el) =>
          el.getBoundingClientRect().bottom < innerHeight && el.scrollWidth <= el.clientWidth + 1,
      ),
  );
  await page.screenshot({ path: join(output, "queue-desktop.png") });
  for (const width of [320, 390, 900]) {
    for (const theme of ["light", "dark"]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate((theme) => {
        document.documentElement.dataset.theme = theme;
      }, theme);
      await cpu.scrollIntoViewIfNeeded();
      await cpu.screenshot({ path: join(output, `cpu-${width}-${theme}.png`) });
      await devices.scrollIntoViewIfNeeded();
      await devices.focus();
      assert(await devices.evaluate((element) => document.activeElement === element));
      assert(await devices.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      assert(
        await devices
          .locator("td")
          .evaluateAll((cells) =>
            cells.every(
              (cell) =>
                cell.scrollWidth <= cell.clientWidth + 1 &&
                cell.scrollHeight <= cell.clientHeight + 1,
            ),
          ),
      );
      await sharedDevice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `devices-${width}-${theme}.png`) });
      await missingDevice.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `devices-missing-${width}-${theme}.png`) });
      await serviceProcess.scrollIntoViewIfNeeded();
      await serviceProcess.screenshot({ path: join(output, `gpu-service-${width}-${theme}.png`) });
      for (const region of [gpu, serviceProcess, queue, active, workers, memory, startup, cpu]) {
        assert(await region.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
      }
      assert(
        await page
          .locator(".page")
          .evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      );
      assert.equal(await active.getByRole("cell").count(), leases.length * 6);
      assert(
        await active
          .locator("td")
          .evaluateAll((cells) =>
            cells.every(
              (cell) =>
                cell.scrollHeight <= cell.clientHeight + 1 &&
                cell.scrollWidth <= cell.clientWidth + 1,
            ),
          ),
      );
      await startup.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `startup-${width}-${theme}.png`) });
      await blockingLink.scrollIntoViewIfNeeded();
      const bounds = await blockingLink.boundingBox();
      assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
      await page.screenshot({ path: join(output, `queue-${width}-${theme}.png`) });
      await active.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `leases-${width}-${theme}.png`) });
      await workers.locator("article").first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `workers-${width}-${theme}.png`) });
    }
  }
  checks.push(
    "320/390/900 px light/dark layouts show device availability, queue explanations and active lease fields without clipping or horizontal scrolling; long names wrap",
  );
  const heldLedger = Promise.withResolvers<void>();
  const enteredLedger = Promise.withResolvers<void>();
  ledgerGate = heldLedger.promise;
  ledgerSeen = enteredLedger.resolve;
  // Let the next poll enter the gate. A manual click can race a poll that disabled the button.
  const refreshing = page.getByText(/Refreshing resources · showing last report/);
  await refreshing.waitFor();
  await enteredLedger.promise;
  const inFlightReads = ledgerReads;
  const refreshButton = page.getByRole("button", { name: "Refresh resources", exact: true });
  assert(await refreshButton.isDisabled());
  assert.equal(await refreshButton.getAttribute("aria-busy"), "true");
  await gpu.getByText("12.7 GiB schedulable", { exact: true }).waitFor();
  await queue.getByText("Capacity protected · synthetic", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    await page.locator(".page").evaluate((element) => {
      element.scrollTop = 0;
    });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: join(output, `refreshing-${theme}.png`) });
  }
  assert.equal(ledgerReads, inFlightReads);
  ledgerGate = null;
  ledgerSeen = () => {};
  heldLedger.resolve();
  await refreshing.waitFor({ state: "hidden" });
  assert.equal(await refreshButton.getAttribute("aria-busy"), "false");
  checks.push(
    "An in-flight resource refresh visibly retains the last capacity and queue, disables duplicate refreshes and completes in both mobile themes",
  );
  failLedger = true;
  const previousReads = ledgerReads;
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  const refreshError = page.getByRole("alert").filter({ hasText: "Resource refresh failed." });
  await refreshError.waitFor();
  assert(ledgerReads > previousReads);
  await refreshError.getByText(/Showing the last received report/).waitFor();
  await gpu.getByText("12.7 GiB schedulable", { exact: true }).waitFor();
  await queue.getByText("Capacity protected · synthetic", { exact: true }).waitFor();
  await page.getByText("Refresh failed · showing last report", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await refreshError.scrollIntoViewIfNeeded();
  assert(await refreshError.evaluate((element) => element.scrollWidth <= element.clientWidth + 1));
  await page.screenshot({ path: join(output, "refresh-failed.png") });
  failLedger = false;
  await refreshError.getByRole("button", { name: "Retry resources", exact: true }).click();
  await refreshError.waitFor({ state: "hidden" });
  checks.push(
    "Failed refresh retains the previous capacity/queue with a dated stale-report warning; retry clears it after success",
  );
  assert.equal(writes, 0);
  assert.equal(preflights.length, 0);
  const panel = page.getByRole("region", { name: "Run assignment" });
  const assign = queue.getByRole("button", { name: "Assign waiting-small", exact: true });
  const confirm = panel.getByRole("button", { name: "Confirm assignment" });
  const workerCard = workers.getByRole("article", { name: "worker-shared" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator(".page").evaluate((el) => {
    el.scrollTop = 0;
  });
  await queue.getByRole("button", { name: "Assign protected-head", exact: true }).click();
  await initialPreviews.promise;
  await workerCard.getByText("Checking…").waitFor();
  assert.equal(staleReads, 3);
  await assign.click();
  previewGate.resolve();
  const localCard = workers.getByRole("article", { name: "synthetic", exact: true });
  const legacy = workers.getByRole("article", { name: "worker-legacy", exact: true });
  await localCard.locator('[data-match="ready"]').waitFor();
  await workerCard.locator('[data-match="wait"]').waitFor();
  await legacy.locator('[data-match="blocked"]').waitFor();
  assert.match(
    (await legacy.locator(".server-gpu").getAttribute("title")) ?? "",
    /No shared scheduling/,
  );
  await workers.locator('[data-match="ready"]').nth(2).waitFor();
  assert.equal(await workers.locator('[data-match="ready"]').count(), 3);
  assert.equal(await workers.locator('[data-match="blocked"]').count(), 3);
  assert.equal(staleReads, 3);
  assert.equal(previews.length, 5);
  const legacyNode = nodes.find((node) => node.name === "worker-legacy");
  assert(legacyNode?.info);
  legacyAvailable = true;
  legacyNode.info.resources.probedAt = new Date(
    Date.parse(resources.probedAt) + 1000,
  ).toISOString();
  await refreshButton.click();
  await legacy.locator('[data-match="ready"]').waitFor();
  assert.equal(previews.length, 6);
  assert.deepEqual(previews.at(-1), {
    mode: "target",
    node: "worker-legacy",
    gpuIds: ["GPU-fixture"],
  });
  await legacy.locator(".server-gpu").click();
  await panel.getByText("Ready", { exact: true }).waitFor();
  legacyAvailable = false;
  legacyNode.info.resources.probedAt = new Date(
    Date.parse(resources.probedAt) + 2000,
  ).toISOString();
  await refreshButton.click();
  await panel.getByText("Blocked", { exact: true }).waitFor();
  assert(await confirm.isDisabled());
  await page.keyboard.press("Escape");
  await confirm.waitFor({ state: "hidden" });
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "Assign waiting-small",
  );
  assert.equal(await workers.locator("[data-match]").count(), 0);
  checks.push(
    "Single-GPU previews are limited to three concurrent reads, cancel superseded batches, explain blocked cards and refresh changed reports only.",
  );
  const checksBeforeDrag = previews.length;
  const beforeDrag = await workerCard.locator(".server-gpu").boundingBox();
  const start = await assign.boundingBox();
  assert(start);
  await page.mouse.move(start.x + 10, start.y + 10);
  await page.mouse.down();
  await page.mouse.move(start.x + 40, start.y + 10, { steps: 5 });
  await workerCard.locator('[data-match="wait"]').waitFor();
  await legacy.locator('[data-match="blocked"]').waitFor();
  await workers.locator('[data-match="ready"]').nth(2).waitFor();
  assert.equal(previews.length, checksBeforeDrag + 5);
  const landing = await workerCard.locator(".server-gpu").boundingBox();
  assert(landing);
  assert.deepEqual(landing, beforeDrag, "A drag must not move its target");
  await page.mouse.move(landing.x + 4, landing.y + landing.height - 4, { steps: 10 });
  await workerCard.locator('.server-gpu[data-drop-target="true"]').waitFor();
  await page.mouse.up();
  await panel.getByText("Will wait").waitFor();
  await panel.getByText(/Waiting for GPU memory/).waitFor();
  const dropped = { mode: "target", node: "worker-shared", gpuIds: ["GPU-fixture"] };
  assert.equal(previews.length, checksBeforeDrag + 6);
  assert.deepEqual(previews.at(-1), dropped);
  assert.equal(assignments.length, 0);
  assert(
    await workers.getByRole("button", { name: "Assign to ssh-fixture", exact: true }).isDisabled(),
  );
  assert(
    await workers
      .getByRole("button", { name: "Assign to worker-offline", exact: true })
      .isDisabled(),
  );
  await page.screenshot({ path: join(output, "placement-desktop.png"), animations: "disabled" });
  await confirm.click();
  await queue.getByText("worker-shared · GPU #0", { exact: true }).waitFor();
  assert.deepEqual(assignments, [dropped]);
  await queue
    .locator(".queue-entry")
    .filter({ hasText: "Small queued experiment" })
    .dragTo(workers.getByRole("article", { name: "worker-legacy", exact: true }).locator("header"));
  await panel.getByText("Blocked").waitFor();
  assert(await confirm.isDisabled());
  await workers.getByRole("button", { name: "Assign to synthetic", exact: true }).click();
  await panel.getByText("Ready").waitFor();
  assert(
    previews.some(
      (choice) => choice.mode === "target" && choice.node === "synthetic" && !choice.gpuIds,
    ),
  );
  rejectAssignment = true;
  await confirm.click();
  await panel
    .getByRole("alert")
    .filter({ hasText: "Assignment changed during validation" })
    .waitFor();
  assert.equal(assignments.length, 1);
  rejectAssignment = false;
  for (const [label, mode] of [
    ["Hold", "manual"],
    ["Automatic", "auto"],
  ] as const) {
    await assign.press("Enter");
    await panel.getByRole("button", { name: label }).press("Enter");
    await panel.getByText("Ready").waitFor();
    await confirm.press("Enter");
    await confirm.waitFor({ state: "hidden" });
    assert.deepEqual(assignments.at(-1), { mode });
  }
  checks.push(
    "Dragging and keyboard selection share preview and confirmation. Offline and observing hosts stay disabled. Blocked, waiting and changed assignments, hold and automatic modes checked.",
  );
  const pair = nodes.find((node) => node.name === "worker-shared");
  const first = pair?.info?.resources.gpus[0];
  assert(pair?.info && first);
  pair.info.resources.gpus.push({ ...first, uuid: "GPU-second", index: 1 });
  await refreshButton.click();
  await workerCard.locator(".server-gpu").nth(1).waitFor();
  await search.fill("batch-01");
  await queue.getByText("Hold for manual assignment").waitFor();
  await page.setViewportSize({ width: 320, height: 844 });
  await queue.getByRole("button", { name: "Assign batch-01" }).click();
  const before = previews.length;
  assert.equal(await workers.locator("[data-match]").count(), 0);
  await workerCard.getByRole("button", { name: "Assign to worker-shared GPU #1" }).click();
  await panel.getByText(/Choose 2 GPUs on one server/).waitFor();
  assert(await confirm.isDisabled());
  assert.equal(previews.length, before);
  await workerCard.getByRole("button", { name: "Assign to worker-shared GPU #0" }).click();
  await panel.getByText("Will wait").waitFor();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.screenshot({ path: join(output, "placement-mobile.png"), animations: "disabled" });
  await confirm.click();
  await confirm.waitFor({ state: "hidden" });
  assert.deepEqual(assignments.at(-1), {
    mode: "target",
    node: "worker-shared",
    gpuIds: ["GPU-second", "GPU-fixture"],
  });
  checks.push(
    "A held dual-GPU run needs two distinct cards on one host. Mobile selection uses UUIDs and skips incomplete previews.",
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  const departingRun = queue.getByRole("button", { name: "Assign batch-01" });
  await departingRun.scrollIntoViewIfNeeded();
  const source = await departingRun.boundingBox();
  assert(source);
  await page.mouse.move(source.x + 8, source.y + 8);
  await page.mouse.down();
  await page.mouse.move(source.x + 38, source.y + 8, { steps: 5 });
  await workerCard.getByRole("button", { name: "Assign to worker-shared", exact: true }).waitFor();
  visibleBatch = batch.slice(1);
  await refreshButton.evaluate((button: HTMLButtonElement) => button.click());
  await departingRun.waitFor({ state: "detached" });
  await page.mouse.up();
  await panel.getByText("This run has left the queue.").waitFor();
  await panel.getByRole("button", { name: "Cancel" }).click();
  await workerCard.getByRole("button", { name: "Open node worker-shared", exact: true }).waitFor();
  checks.push(
    "A run leaving the queue mid-drag keeps cancellation accessible and restores navigation.",
  );
  const previousPages = runPages;
  await sendRunEvent(page, "error");
  const refreshDetails = page.getByRole("button", { name: "Refresh run details", exact: true });
  await refreshDetails.waitFor();
  waiting.push(arrival);
  await search.fill(arrival.id);
  await refreshButton.click();
  await queue.getByText("Run details unavailable").first().waitFor();
  await search.fill("New manual evaluation");
  await queue.getByText("Search results may be incomplete").waitFor();
  assert.equal(await queue.getByText("No waiting runs match this search.").count(), 0);
  assert.equal(runPages, previousPages);
  await refreshDetails.click();
  const arrived = queue.getByRole("button", { name: `Assign ${arrival.id}` });
  await arrived.waitFor();
  assert.equal(runPages, previousPages + 1);
  assert.equal(await search.inputValue(), "New manual evaluation");
  checks.push(
    "A disconnected queue can load new manual Runs without resetting search or reloading the list on every probe.",
  );

  const previousAssignments = assignments.length;
  await arrived.click();
  await panel.getByRole("button", { name: "Automatic", exact: true }).click();
  await confirm.click();
  await placementEntered.promise;
  await sendRunEvent(page, "open");
  await refreshDetails.waitFor({ state: "hidden" });
  await queue.getByText(/1 of \d+ queued runs/).waitFor();
  await sendRunEvent(page, "error");
  await refreshDetails.waitFor();
  placementRelease.resolve();
  await queue.getByText("Automatic", { exact: true }).waitFor();
  await panel.getByText(`${arrival.id} · Automatic`, { exact: true }).waitFor();
  assert.equal(runPages, previousPages + 2);
  assert.equal(assignments.length, previousAssignments + 1);
  assert.equal(assignmentReads, 1);
  checks.push(
    "An overlapping reconnect snapshot cannot hide a confirmed change. Only the affected Run is read again.",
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
  await writeFile(
    join(output, "failure.json"),
    JSON.stringify(
      { error: String(error), url: page.url(), errors, unexpected, browserFailures, checks },
      null,
      2,
    ),
  );
  await page
    .screenshot({ path: join(output, "failure.png"), fullPage: true })
    .catch(() => undefined);
  console.error(`GPU memory browser failed: ${output}`);
  throw error;
} finally {
  placementRelease.resolve();
  await browser.close();
  await server.close();
}
