// Real Chromium; synthetic API and GPU telemetry, production capacity projection. No GPU/Docker/model.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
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
  type RunSpecInput,
} from "../../../orbit/src/contracts/index.ts";
import {
  cpuCapacity,
  hostProtection,
  memoryCapacity,
} from "../../../orbit/src/resources/allocate.ts";
import { gpuCapacity } from "../../../orbit/src/resources/gpu-capacity.ts";
import { conversationRun } from "../fixtures/conversation.ts";

const output = await mkdtemp(join(tmpdir(), "orbit-gpu-memory-browser-"));
const checks: string[] = [];
const errors: string[] = [];
const browserFailures: string[] = [];
const unexpected: string[] = [];
const preflights: RunSpecInput[] = [];
let writes = 0;
let failLedger = true;
let ledgerReads = 0;
let ledgerGate: Promise<void> | null = null;
let ledgerSeen = () => {};
let failRunDetails = false;
let runDetailsGate: Promise<void> | null = null;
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
    spec: { ...base.spec, name: `Batch experiment ${number}`, group: "bulk-round21" },
    reason: index === 22 ? "waiting for special device" : "waiting for CPUs",
  });
});
let visibleBatch = batch;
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
resources.admission = { starting: 4, maxStarting: 4, reason: hostProtection(resources, 4, 4) };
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
  if (path === "/api/v1/stream")
    return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
  if (path.endsWith("/health")) return route.fulfill({ json: { ok: true } });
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
  if (path === "/api/v1/runs/check") {
    preflights.push(route.request().postDataJSON());
    return route.fulfill({
      json: { checks: [{ name: "fixture", ok: false, detail: "Synthetic stop before creation" }] },
    });
  }
  if (path === "/api/v1/runs") {
    if (route.request().method() === "POST") writes++;
    else {
      if (runDetailsGate) await runDetailsGate;
      if (failRunDetails)
        return route.fulfill({ status: 503, json: { error: "Synthetic Run details unavailable" } });
      return route.fulfill({
        json: { runs: [...runs, ...waiting, ...batch, remotePending], next: null },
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
  for (const key of ["node", "queue", "queue_page"])
    assert(!new URL(page.url()).searchParams.has(key));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`http://127.0.0.1:${address.port}/resources?node=synthetic`);
  await page.locator(".gpu").getByText("shared", { exact: true }).waitFor();
  assert.equal(
    await page.getByRole("button", { name: "Show local resources", exact: true }).count(),
    0,
  );
  await page.goto(`http://127.0.0.1:${address.port}/resources`);
  checks.push(
    "Unknown node links are explicit in both 320px themes; choosing local resources clears node/queue filters, and the actual local node name remains a valid alias",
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
  checks.push(
    "Resource reports explain concurrent startup protection separately from GPU/RAM capacity",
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
  const workers = page.getByRole("region", { name: "Worker nodes", exact: true });
  await workers
    .getByRole("article", { name: "worker-shared", exact: true })
    .getByText("1 GPU with room · up to 12.7 GiB per GPU", { exact: true })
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
  await queue.scrollIntoViewIfNeeded();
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
  await page.getByRole("button", { name: "Refresh resources", exact: true }).click();
  await enteredLedger.promise;
  const inFlightReads = ledgerReads;
  const refreshing = page.getByText(/Refreshing resources · showing last report/);
  await refreshing.waitFor();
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
  await browser.close();
  await server.close();
}
