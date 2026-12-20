import { describe, expect, it } from "vitest";
import { formatLedger } from "../src/cli/format.ts";
import type { Lease, NodeResources } from "../src/contracts/index.ts";
import { ResourceRequest } from "../src/contracts/index.ts";
import {
  allocate,
  allocateRoles,
  cpuCapacity,
  cpuOutside,
  infeasible,
  memoryCapacity,
} from "../src/resources/allocate.ts";
import { CpuMeter, parseProcStat } from "../src/resources/probe.ts";
import { queueReservation } from "../src/resources/queue.ts";

const gpu = (index: number, over: Partial<NodeResources["gpus"][number]> = {}) => ({
  index,
  uuid: `GPU-${index}`,
  name: "RTX 3090",
  memTotalMiB: 24576,
  memUsedMiB: 10,
  utilPct: 0,
  externalMemMiB: 10,
  available: true,
  processes: [],
  ...over,
});

const node: NodeResources = {
  node: "n",
  probedAt: "",
  gpus: [
    gpu(0),
    gpu(1, { memUsedMiB: 5000, externalMemMiB: 5000, available: false }),
    gpu(2),
    gpu(3, { memUsedMiB: 500 }),
  ],
  gpuError: null,
  devices: [],
  cpu: { count: 16, load1: 0, busy: 0 },
  memory: { totalGB: 100, availableGB: 80 },
  disk: { path: "/", totalGB: 1, freeGB: 1 },
};

const lease = (gpuIds: string[], cpus = 4, memGB = 16): Lease => ({
  id: "l",
  runId: "r",
  node: "n",
  roles: [],
  gpuIds,
  cpus,
  memGB,
  state: "active",
  createdAt: "",
  releasedAt: null,
});

const req = (r: Partial<ResourceRequest>) => ResourceRequest.parse(r);

describe("allocate", () => {
  it("skips externally busy and leased GPUs, preferring the least used", () => {
    expect(allocate(req({ gpus: 2 }), node, [])).toEqual({ ok: true, gpuIds: ["GPU-0", "GPU-2"] });
    expect(allocate(req({ gpus: 1 }), node, [lease(["GPU-0"])])).toEqual({
      ok: true,
      gpuIds: ["GPU-2"],
    });
  });

  it("queues with a reason when GPUs are short", () => {
    const a = allocate(req({ gpus: 3 }), node, [lease(["GPU-0"])]);
    expect(a).toEqual({ ok: false, reason: "waiting for GPUs (2/3 free, 1 busy outside Orbit)" });
  });

  it("honours pinned GPUs by index or uuid", () => {
    expect(allocate(req({ gpus: 1, gpuIds: ["3"] }), node, [])).toEqual({
      ok: true,
      gpuIds: ["GPU-3"],
    });
    expect(allocate(req({ gpus: 1, gpuIds: ["GPU-1"] }), node, []).ok).toBe(false);
  });

  it("accounts CPU and memory leases", () => {
    expect(allocate(req({ cpus: 10 }), node, [lease([], 8)]).ok).toBe(false);
    expect(allocate(req({ memGB: 50 }), node, [lease([], 1, 50)]).ok).toBe(false);
    expect(allocate(req({ memGB: 85 }), node, []).ok).toBe(false); // above MemAvailable
  });

  it("rejects requests the node can never satisfy", () => {
    expect(infeasible(req({ gpus: 5 }), node)).toMatch(/has 4 matching/);
    expect(infeasible(req({ gpus: 1, gpuMemGB: 40 }), node)).toMatch(/has 0 matching/);
    expect(infeasible(req({ cpus: 32 }), node)).toMatch(/CPUs/);
    expect(infeasible(req({ gpus: 4 }), node)).toBeNull();
  });
});

describe("CPU use outside Orbit", () => {
  const at = "2026-10-02T12:00:00.000Z";
  const busy = (n: number): NodeResources => ({
    ...node,
    probedAt: at,
    cpu: { count: 80, load1: n, busy: n },
  });
  const leaseAt = (cpus: number, ageMs: number): Lease => ({
    ...lease([], cpus, 1),
    createdAt: new Date(Date.parse(at) - ageMs).toISOString(),
  });

  it("queues behind processes Orbit did not start", () => {
    expect(allocate(req({ cpus: 16 }), busy(48), []).ok).toBe(true);
    expect(allocate(req({ cpus: 40 }), busy(48), [])).toEqual({
      ok: false,
      reason: "waiting for CPUs (36/40 free, ~44 busy outside Orbit or unattributed)",
    });
    // Background noise (≤ 5% of the cores) does not block a whole-node request.
    expect(allocate(req({ cpus: 80 }), busy(3), []).ok).toBe(true);
  });

  it("does not let an idle warm environment hide external CPU use after its lease ages", () => {
    const resources = busy(48);
    resources.cpu.usedByRunCpus = { r: 0 };
    expect(allocate(req({ cpus: 8 }), resources, [leaseAt(32, 120_000)])).toEqual({
      ok: false,
      reason: "waiting for CPUs (4/8 free, ~44 busy outside Orbit or unattributed)",
    });
  });

  it("credits measured use immediately and keeps unmeasured budgets regardless of age", () => {
    const resources = busy(48);
    resources.cpu.usedByRunCpus = { r: 32 };
    expect(cpuOutside(resources, [leaseAt(32, 0)])).toBe(12);
    expect(cpuCapacity(resources.cpu, [leaseAt(32, 0)])).toEqual({
      freeCpus: 36,
      reservedCpus: 32,
      creditedCpus: 32,
      outsideCpus: 12,
      measuredRuns: 1,
      totalRuns: 1,
    });
    for (const age of [0, 120_000]) {
      const unmeasured = [leaseAt(32, age)];
      expect(cpuOutside(busy(48), unmeasured)).toBe(44);
      expect(allocate(req({ cpus: 8 }), busy(48), unmeasured)).toMatchObject({ ok: false });
      expect(allocate(req({ cpus: 4 }), busy(48), unmeasured).ok).toBe(true);
    }
  });

  it("credits only active owned budgets once and preserves unknown values", () => {
    const resources = busy(48);
    const held = leaseAt(16, 120_000);
    resources.cpu.usedByRunCpus = { r: 99, unrelated: 99 };
    expect(cpuCapacity(resources.cpu, [held, held])).toMatchObject({
      reservedCpus: 32,
      creditedCpus: 16,
      outsideCpus: 28,
      measuredRuns: 1,
    });
    expect(cpuCapacity(resources.cpu, [{ ...held, state: "released" }])).toMatchObject({
      reservedCpus: 0,
      creditedCpus: 0,
      outsideCpus: 44,
      measuredRuns: 0,
    });
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      resources.cpu.usedByRunCpus = { r: invalid };
      expect(cpuCapacity(resources.cpu, [held])).toMatchObject({
        creditedCpus: 0,
        measuredRuns: 0,
      });
    }
  });

  it("measures /proc/stat: rises at once, falls slowly", () => {
    expect(parseProcStat("cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3 4\n")).toEqual({
      busy: 150,
      iowait: 50,
      total: 1000,
    });
    expect(parseProcStat("garbage")).toBeNull();
    const m = new CpuMeter();
    expect(m.sample({ busy: 0, total: 0 }, 8, 5, 0)).toBe(5); // first sample: load average
    expect(m.sample({ busy: 100, total: 200 }, 8, 5, 2000)).toBe(4); // half busy on 8 cores
    expect(m.sample({ busy: 100, total: 200 }, 8, 5, 2500)).toBe(4); // < 1 s apart: unchanged
    expect(m.sample({ busy: 300, total: 400 }, 8, 5, 4000)).toBe(8); // all busy: immediately
    const after = m.sample({ busy: 300, total: 600 }, 8, 5, 6000); // idle for 2 s
    expect(after).toBeGreaterThan(7);
    expect(after).toBeLessThan(8);
  });
});

describe("role allocation", () => {
  const req = (role: string, gpus: number, extra: object = {}) => ({
    role,
    gpus,
    cpus: 2,
    memGB: 4,
    ...extra,
  });

  it("gives each role its own cards, never the same one twice", () => {
    const a = allocateRoles([req("main", 0), req("sim", 1), req("policy", 1)], node, []);
    expect(a.ok && a.roles).toEqual([
      { role: "main", devices: [], gpuIds: [], cpus: 2, memGB: 4 },
      // GPU-1 is busy outside Orbit in this fixture, so the roles take the free cards.
      { role: "sim", devices: [], gpuIds: ["GPU-0"], cpus: 2, memGB: 4 },
      { role: "policy", devices: [], gpuIds: ["GPU-2"], cpus: 2, memGB: 4 },
    ]);
    expect(a.ok && a.gpuIds).toEqual(["GPU-0", "GPU-2"]);
  });

  it("waits instead of starting half of a heterogeneous requirement", () => {
    const small = node.gpus.slice(0, 1).map((g) => ({ ...g }));
    const half = { ...node, gpus: small };
    const a = allocateRoles([req("sim", 1), req("policy", 1)], half, []);
    expect(a).toMatchObject({ ok: false });
    // The whole requirement is checked first: two roles, one free card.
    expect(!a.ok && a.reason).toMatch(/waiting for GPUs \(1\/2 free\)/);
  });

  it("counts the cards another lease already holds", () => {
    // Three cards: GPU-0 held by another lease, GPU-1 busy outside Orbit.
    const busy = { ...node, gpus: node.gpus.slice(0, 3) };
    const held = { ...lease(["GPU-0"]) } as Lease;
    const a = allocateRoles([req("main", 1)], busy, [held]);
    expect(a.ok && a.roles[0]?.gpuIds).toEqual(["GPU-2"]);
  });
});

describe("RAM reservations not yet observed in host use", () => {
  const budget = { ...lease([], 1, 12), runId: "held" };
  const memory = { totalGB: 100, availableGB: 20 };
  it("retains startup budgets until measured use or confirmed lease release", () => {
    expect(memoryCapacity(memory, [budget])).toMatchObject({
      freeGB: 8,
      reservedGB: 12,
      pendingGB: 12,
      measuredRuns: 0,
    });
    expect(memoryCapacity({ ...memory, usedByRunGB: { held: 4 } }, [budget])).toMatchObject({
      freeGB: 12,
      pendingGB: 8,
      measuredRuns: 1,
    });
    expect(memoryCapacity(memory, [{ ...budget, state: "released" }])).toMatchObject({
      freeGB: 20,
      reservedGB: 0,
      pendingGB: 0,
    });
  });
  it("does not add observed use twice or lend it to a different Run", () => {
    expect(memoryCapacity({ ...memory, usedByRunGB: { held: 20 } }, [budget]).freeGB).toBe(20);
    expect(memoryCapacity({ ...memory, usedByRunGB: { other: 20 } }, [budget]).freeGB).toBe(8);
    expect(
      memoryCapacity({ ...memory, usedByRunGB: { held: 12 } }, [
        budget,
        { ...budget, id: "duplicate" },
      ]).pendingGB,
    ).toBe(12);
    expect(memoryCapacity({ ...memory, usedByRunGB: { held: 0 } }, [budget])).toMatchObject({
      pendingGB: 12,
      measuredRuns: 1,
    });
  });
  it("keeps the total lease ceiling and clamps unavailable memory at zero", () => {
    expect(
      memoryCapacity({ totalGB: 20, availableGB: 20, usedByRunGB: { held: 12 } }, [budget]).freeGB,
    ).toBe(6);
    expect(memoryCapacity({ ...memory, availableGB: 4 }, [budget]).freeGB).toBe(0);
    expect(memoryCapacity({ ...memory, usedByRunGB: { held: Number.NaN } }, [budget]).freeGB).toBe(
      8,
    );
  });
});

it("distinguishes active Docker Runs, adaptive limits, and the most recent window", () => {
  const report = (admission: NodeResources["admission"]) =>
    formatLedger({ resources: { ...node, admission }, leases: [], queued: [], nodes: [] });
  const fixed = {
    starting: 1,
    maxStarting: 2,
    reason: null,
    activeDockerRuns: 5,
    maxConcurrentDockerRuns: 4,
  };
  expect(report(fixed)).not.toContain("adaptive");
  const adaptive = { limit: 4, ceiling: 16, initial: 4, step: 2, windowSec: 120 };
  expect(report({ ...fixed, adaptive })).toContain("awaiting first window");
  const last = {
    at: "2026-12-17T00:02:00Z",
    elapsedMs: 120000,
    from: 6,
    to: 4,
    reason: "oom",
    backlogged: true,
    activeDockerRuns: 4,
    metric: "trials" as const,
    ratePerMinute: 1.5,
    validTrials: 3,
    invalidTrials: 1,
    completedRuns: 6,
    ooms: 1,
    cpuPct: 45,
    memoryAvailablePct: 8,
    ioPct: 0,
    startupMs: 200,
    stale: true,
  };
  const text = report({ ...fixed, adaptive: { ...adaptive, last } });
  expect(text).toContain("5/4 active");
  expect(text).toContain("Docker limit 4, ceiling 16, initial 4, step 2, window 120s");
  expect(text).toContain("6 → 4 (oom) · backlogged");
  expect(text).toContain("1.50 valid trials/min · successful Runs 6 · trials 3 valid, 1 invalid");
  expect(text).toContain("CPU 45.0% · RAM available 8.0% · OOM events 1 · I/O pressure 0.0%");
  expect(text).toContain("mean startup 200 ms · inference data stale or unavailable");
  expect(text).not.toContain("inference waiting");
  expect(text).not.toContain("Inference limit");
  const dual = report({
    ...fixed,
    activeInferenceRuns: 3,
    adaptive: {
      ...adaptive,
      version: 4,
      inference: { limit: 2, ceiling: 8, initial: 3, cooldown: 2 },
      last: {
        ...last,
        ioState: "isolated",
        ioPct: 32,
        ioAvg60Pct: 2.5,
        ioFullPct: 0,
        pressure: ["oom"],
        jointBlockedMs: 1200,
        inference: {
          from: 3,
          to: 2,
          active: 3,
          completedRuns: 1,
          reason: "rollback",
          pressure: ["inference-queue"],
          blockedMs: 2300,
          drainingMs: 1200,
        },
      },
    },
  });
  expect(dual).toContain(
    "Inference limit 2, ceiling 8, initial 3 · 3/2 active · probe from - · cooldown 2 windows",
  );
  expect(dual).toContain("Docker 6 → 4 (oom) · I/O isolated · host pressure oom");
  expect(dual).toContain("Inference 3 → 2 (rollback) · inference pressure inference-queue");
  expect(dual).toContain("I/O pressure 32.0% · I/O avg60 2.5% · I/O full avg10 0.0%");
  expect(dual).toContain("inference blocked 2.3s · inference draining 1.2s · jointly blocked 1.2s");
  expect(dual).not.toContain("queue ownership");
  const attributed = report({
    ...fixed,
    adaptive: {
      ...adaptive,
      version: 5,
      attributeQueue: true,
      recoverFloor: false,
      inference: { limit: 2, ceiling: 6, initial: 3 },
      last: {
        ...last,
        stale: false,
        waiting: 2,
        localWaiting: 0,
        queueCoverageMs: 60000,
        queuedMs: 4500,
        localQueuedMs: 0,
        requests: 3,
        localRequests: 0,
        floorWindows: 0,
        inference: {
          from: 2,
          to: 2,
          reason: "hold",
          active: 2,
          completedRuns: 1,
          blockedMs: 0,
          drainingMs: 0,
          queueState: "waiting",
          queueScope: "external",
        },
      },
    },
  });
  expect(attributed).toContain("queue attribution on · single-slot recovery off");
  expect(attributed).toContain("single-slot windows 0");
  expect(attributed).toContain("queue state waiting · queue ownership external · local waiting 0");
  expect(attributed).toContain(
    "queue nonempty 4.5s of 60s observed · local queue nonempty 0s · local requests 0",
  );
});

it("shows each static share and active reservations in the ledger", () => {
  const staticSplit = {
    dockerPerChain: 2,
    cpusPerChain: 8,
    memGBPerChain: 40,
    chains: [
      { chain: "a", docker: 2, cpus: 4, memGB: 12 },
      { chain: "b", docker: 0, cpus: 0, memGB: 0 },
    ],
  };
  const resources = {
    ...node,
    admission: { starting: 0, maxStarting: 1, reason: null, staticSplit },
  };
  const text = formatLedger({ resources, leases: [], queued: [], nodes: [] });
  expect(text).toContain("per chain 2 Docker slots, 8.00 CPUs, 40.00 GB");
  expect(text).toContain("a  2 Docker, 4 CPUs, 12 GB reserved");
  expect(text).toContain("b  0 Docker, 0 CPUs, 0 GB reserved");
});

it("keeps CPU capacity consistent in CLI output and queue recovery projections", () => {
  const resources: NodeResources = {
    ...node,
    cpu: { count: 16, busy: 12, load1: 12, usedByRunCpus: { r: 0 } },
  };
  const held = lease([], 8, 1);
  resources.cpu.scheduling = cpuCapacity(resources.cpu, [held]);
  expect(formatLedger({ resources, leases: [held], queued: [], nodes: [] })).toContain(
    "0.00 CPUs schedulable; 0.00 measured within active budgets; 11.00 outside or unattributed; readings for 1/1 active runs",
  );
  const role = { role: "main", gpus: 0, cpus: 8, memGB: 1, devices: [] };
  expect(queueReservation("next", [role], resources, [held])).toBeNull();
  resources.cpu.usedByRunCpus = { r: 8 };
  expect(queueReservation("next", [role], resources, [held])?.cpus).toBe(8);
  delete resources.cpu.scheduling;
  expect(formatLedger({ resources, leases: [held], queued: [], nodes: [] })).toContain(
    "CPU scheduling capacity not reported by this node",
  );
});
