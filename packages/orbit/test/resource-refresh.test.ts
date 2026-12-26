// Real RunService, scheduler and SQLite; hardware probes and launches are explicit test doubles.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, NodeResources, Run, type RunSpec } from "../src/contracts/index.ts";
import { RunService } from "../src/runs/service.ts";
import { initializeRun } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

const fixtures: { home: string; runs: RunService; store: Store }[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function resource(availableGB = 60) {
  return NodeResources.parse({
    node: "fixture",
    probedAt: new Date().toISOString(),
    gpuError: null,
    gpuSharingVersion: 1,
    cpu: { count: 8, load1: 0, busy: 0 },
    memory: { totalGB: 64, availableGB },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
    gpus: [
      {
        index: 0,
        uuid: "GPU-fixture",
        name: "Synthetic",
        memTotalMiB: 24576,
        memUsedMiB: 0,
        externalMemMiB: 0,
        memoryReliable: true,
        available: true,
        utilPct: 0,
        processes: [],
      },
    ],
  });
}
function fixture(probe: () => Promise<NodeResources>) {
  const home = mkdtempSync(join(tmpdir(), "orbit-resource-refresh-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const runs = new RunService({ store, paths, probe, maxStarting: 1 });
  const result = { home, store, runs };
  fixtures.push(result);
  return result;
}
function held() {
  return Lease.parse({
    id: "lease",
    runId: "warm-holder",
    node: "fixture",
    gpuIds: ["GPU-fixture"],
    roles: [{ role: "main", gpuIds: ["GPU-fixture"], cpus: 2, memGB: 4, gpuReservationGB: 4 }],
    cpus: 2,
    memGB: 4,
    state: "active",
    createdAt: new Date().toISOString(),
    releasedAt: null,
  });
}

it("shares one in-flight probe across forced and uncached reads", async () => {
  const gate = Promise.withResolvers<NodeResources>();
  const probe = vi.fn(() => gate.promise);
  const f = fixture(probe);
  const reads = [
    f.runs.resources(),
    f.runs.resources(true),
    f.runs.resources(true),
    f.runs.resources(),
  ];
  const calls = probe.mock.calls.length;
  gate.resolve(resource());
  const reports = await Promise.all(reads);
  expect(calls).toBe(1);
  expect(reports.every((report) => report.probedAt === reports[0]?.probedAt)).toBe(true);
  expect(f.store.listRuns()).toEqual([]);
  expect(f.store.activeLeases()).toEqual([]);
});

it("keeps the short cache and starts a new probe after settlement or expiry", async () => {
  vi.useFakeTimers();
  const probe = vi.fn(async () => resource());
  const f = fixture(probe);
  const first = await f.runs.resources();
  vi.advanceTimersByTime(1999);
  expect((await f.runs.resources()).probedAt).toBe(first.probedAt);
  expect(probe).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect((await f.runs.resources()).probedAt).not.toBe(first.probedAt);
  expect(probe).toHaveBeenCalledTimes(2);
  await f.runs.resources(true);
  expect(probe).toHaveBeenCalledTimes(3);
});

it("recomputes CPU, RAM and GPU budgets from current leases while sharing hardware data", async () => {
  const gate = Promise.withResolvers<NodeResources>();
  const probe = vi.fn(() => gate.promise);
  const f = fixture(probe);
  const reading = f.runs.resources(true);
  const heartbeat = f.runs.workerLoad();
  const lease = held();
  f.store.putLease(lease);
  gate.resolve(resource());
  const occupied = await reading;
  expect(await heartbeat).toEqual({ resources: occupied, leases: [lease], queued: 0 });
  expect(occupied.cpu.scheduling?.reservedCpus).toBe(2);
  expect(occupied.memory.scheduling?.pendingGB).toBe(4);
  expect(occupied.gpus[0]?.scheduling?.reservedMiB).toBe(4096);
  // A warm environment's idle/closing status cannot release its active lease.
  const idle = await f.runs.resources();
  expect(idle.gpus[0]?.scheduling?.freeMiB).toBe(occupied.gpus[0]?.scheduling?.freeMiB);
  f.store.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
  const released = await f.runs.resources();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(released.cpu.scheduling?.reservedCpus).toBe(0);
  expect(released.memory.scheduling?.pendingGB).toBe(0);
  expect(released.gpus[0]?.scheduling?.reservedMiB).toBe(0);
  expect(released.gpus[0]?.scheduling?.freeMiB).toBe(
    (occupied.gpus[0]?.scheduling?.freeMiB ?? 0) + 4096,
  );
  expect(occupied.gpus[0]?.scheduling?.reservedMiB).toBe(4096);
});

it("clears a rejected shared probe for an explicit retry without inventing resources", async () => {
  const gate = Promise.withResolvers<NodeResources>();
  const probe = vi.fn(() => gate.promise);
  const f = fixture(probe);
  const replies = Promise.allSettled([f.runs.resources(), f.runs.resources(true)]);
  gate.reject(new Error("synthetic hardware failure"));
  expect((await replies).map((reply) => reply.status)).toEqual(["rejected", "rejected"]);
  expect(probe).toHaveBeenCalledTimes(1);
  probe.mockImplementation(async () => resource(40));
  expect((await f.runs.resources(true)).memory.availableGB).toBe(40);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("retains a recent last report during refresh but does not renew its age after failure", async () => {
  vi.useFakeTimers();
  const probe = vi.fn(async () => resource(40));
  const f = fixture(probe);
  const first = await f.runs.resources();
  vi.advanceTimersByTime(1000);
  const gate = Promise.withResolvers<NodeResources>();
  probe.mockImplementation(() => gate.promise);
  const refreshing = f.runs.resources(true);
  const failed = expect(refreshing).rejects.toThrow("synthetic refresh failure");
  expect((await f.runs.resources()).probedAt).toBe(first.probedAt);
  gate.reject(new Error("synthetic refresh failure"));
  await failed;
  expect((await f.runs.resources()).memory.availableGB).toBe(40);
  vi.advanceTimersByTime(1000);
  probe.mockImplementation(() => {
    throw new Error("synchronous probe failure");
  });
  await expect(f.runs.resources()).rejects.toThrow("synchronous probe failure");
  probe.mockImplementation(async () => resource(20));
  expect((await f.runs.resources()).memory.availableGB).toBe(20);
  expect(probe).toHaveBeenCalledTimes(4);
});

it("lets scheduling join an API refresh and still accounts for its newly granted lease", async () => {
  const gate = Promise.withResolvers<NodeResources>();
  const probe = vi.fn(() => gate.promise);
  const f = fixture(probe);
  const internal = f.runs as unknown as {
    launch(id: string): Promise<void>;
    localBlocker(spec: RunSpec): Promise<string | null>;
  };
  vi.spyOn(internal, "localBlocker").mockResolvedValue(null);
  const launch = vi.spyOn(internal, "launch").mockResolvedValue();
  mkdirSync(f.runs.dirs("queued").root, { recursive: true });
  initializeRun(f.runs.dirs("queued"), { deferOutput: true });
  f.store.putRun(
    Run.parse({
      id: "queued",
      spec: { image: "fixture", command: ["true"], resources: { cpus: 1, memGB: 1 } },
      state: "queued",
      reason: null,
      exitCode: null,
      node: "fixture",
      image: "fixture",
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "synthetic fixture",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
    }),
  );
  const reading = f.runs.resources(true);
  const tick = f.runs.tick();
  gate.resolve(resource());
  await Promise.all([reading, tick]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledExactlyOnceWith("queued");
  const report = await f.runs.resources();
  expect(report.admission).toMatchObject({ starting: 1, maxStarting: 1 });
  expect(report.admission?.reason).toContain("starting run");
  expect(report.cpu.scheduling?.reservedCpus).toBe(1);
  expect(report.memory.scheduling?.pendingGB).toBe(1);
});
