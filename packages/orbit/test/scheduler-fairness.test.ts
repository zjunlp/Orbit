// Real scheduler/SQLite; synthetic telemetry, lease cleanup and launch are explicit test doubles.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, NodeResources, Run, type RunSpec } from "../src/contracts/index.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const fixtures: { home: string; store: Store; runs: RunService }[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-queue-fairness-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: "fixture",
    probedAt: new Date().toISOString(),
    gpuError: null,
    gpuSharingVersion: 1,
    cpu: { count: 16, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
    gpus: [
      {
        index: 0,
        uuid: "GPU-a",
        name: "Synthetic",
        memTotalMiB: 24576,
        memUsedMiB: 16384,
        externalMemMiB: 16384,
        memoryReliable: true,
        available: false,
        utilPct: 0,
        processes: ["holder-a", "holder-b"].map((runId, i) => ({
          pid: i + 1,
          runId,
          memMiB: 6144,
          user: null,
          command: null,
          container: null,
          startedAt: null,
        })),
      },
    ],
  });
  for (const runId of ["holder-a", "holder-b"])
    store.putLease(
      Lease.parse({
        id: `lease-${runId}`,
        runId,
        node: "fixture",
        gpuIds: ["GPU-a"],
        roles: [{ role: "main", gpuIds: ["GPU-a"], gpuReservationGB: 6, cpus: 1, memGB: 1 }],
        cpus: 1,
        memGB: 1,
        state: "active",
        createdAt: new Date(Date.now() - 600_000).toISOString(),
        releasedAt: null,
      }),
    );
  const runs = new RunService({ store, paths, probe: async () => resources });
  const internal = runs as unknown as {
    launch(id: string): Promise<void>;
    localBlocker(spec: RunSpec): Promise<string | null>;
  };
  const launch = vi.spyOn(internal, "launch").mockResolvedValue();
  vi.spyOn(internal, "localBlocker").mockResolvedValue(null);
  fixtures.push({ home, store, runs });
  return { home, paths, store, runs, resources, internal, launch };
}
function queue(
  f: ReturnType<typeof fixture>,
  id: string,
  reservation: number,
  ageMs = 0,
  extra = {},
) {
  const run = Run.parse({
    id,
    spec: {
      name: id,
      image: "fixture",
      command: ["true"],
      resources: { gpus: 1, gpuReservationGB: reservation, cpus: 1, memGB: 1 },
      ...extra,
    },
    state: "queued",
    reason: null,
    exitCode: null,
    node: "fixture",
    image: "fixture",
    containerId: null,
    lease: null,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: new Date(Date.now() - ageMs).toISOString(),
    startedAt: null,
    endedAt: null,
  });
  f.store.putRun(run);
  return run;
}
it("protects the capacity an older large request needs instead of repeatedly admitting smaller requests", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("older")?.state).toBe("queued");
  expect(f.runs.get("younger")?.state).toBe("queued");
  expect(f.store.activeLeases()).toHaveLength(2);
});
it("still backfills before the waiting grace", async () => {
  const f = fixture();
  queue(f, "older", 18, 1000);
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("younger")?.state).toBe("starting");
});

it("lets the protected request start once cleanup releases enough capacity, without granting a planning lease", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  for (let i = 0; i < 5; i++) {
    queue(f, `younger-${i}`, 2);
    await f.runs.tick();
    expect(f.store.activeLeases()).toHaveLength(2);
  }
  expect(f.runs.get("older")?.queue).toEqual({ protectedOn: "fixture", blockedBy: [] });
  expect(f.runs.get("younger-0")?.queue?.blockedBy).toEqual([{ node: "fixture", runId: "older" }]);
  const card = f.resources.gpus[0];
  if (!card) throw new Error("Missing synthetic card");
  for (const [index, lease] of f.store.activeLeases().entries()) {
    f.store.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
    card.processes = card.processes.filter((p) => p.runId !== lease.runId);
    card.memUsedMiB -= 6144;
    card.externalMemMiB -= 6144;
    await f.runs.tick();
    expect(f.runs.get("older")?.state).toBe(index === 0 ? "queued" : "starting");
  }
  expect(f.runs.get("older")?.queue).toBeUndefined();
  expect(f.store.activeLeases().map((lease) => lease.runId)).toEqual(["older"]);
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("older");
});

it("keeps disjoint GPU capacity usable and does not protect a request blocked by external occupancy", async () => {
  const f = fixture();
  const card = f.resources.gpus[0];
  if (!card) throw new Error("Missing synthetic card");
  f.resources.gpus.push({
    ...card,
    uuid: "GPU-b",
    index: 1,
    processes: [],
    memUsedMiB: 0,
    externalMemMiB: 0,
    available: true,
  });
  queue(f, "older", 18, 600_000, {
    resources: { gpus: 1, gpuIds: ["GPU-a"], gpuReservationGB: 18, cpus: 1, memGB: 1 },
  });
  queue(f, "other-card", 2);
  await f.runs.tick();
  expect(f.runs.get("other-card")?.lease?.gpuIds).toEqual(["GPU-b"]);
  card.processes = [];
  card.memUsedMiB = 8192;
  card.externalMemMiB = 8192;
  queue(f, "external-limited", 2, 0, {
    resources: { gpus: 1, gpuIds: ["GPU-a"], gpuReservationGB: 2, cpus: 1, memGB: 1 },
  });
  await f.runs.tick();
  expect(f.runs.get("older")?.queue).toBeUndefined();
  expect(f.runs.get("external-limited")?.state).toBe("starting");
});

it("protects a multi-GPU allocation while allowing smaller work that still leaves enough capacity", async () => {
  const f = fixture();
  const card = f.resources.gpus[0];
  if (!card) throw new Error("Missing synthetic card");
  f.resources.gpus.push({
    ...card,
    uuid: "GPU-b",
    index: 1,
    processes: [],
    memUsedMiB: 0,
    externalMemMiB: 0,
    available: true,
  });
  queue(f, "older", 18, 600_000, {
    resources: { gpus: 2, gpuReservationGB: 18, cpus: 1, memGB: 1 },
  });
  queue(f, "fitting-backfill", 2, 1000);
  queue(f, "contending-backfill", 6);
  await f.runs.tick();
  expect(f.runs.get("older")?.queue?.protectedOn).toBe("fixture");
  expect(f.runs.get("fitting-backfill")?.lease?.gpuIds).toEqual(["GPU-b"]);
  expect(f.runs.get("contending-backfill")?.queue?.blockedBy).toEqual([
    { node: "fixture", runId: "older" },
  ]);
  expect(f.store.activeLeases()).toHaveLength(3);
});

it("removes protection when the head is cancelled, including cancellation during a placement await", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  queue(f, "younger", 2);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<string | null>();
  vi.mocked(f.internal.localBlocker).mockImplementation((spec) => {
    if (spec.name === "younger") {
      entered.resolve();
      return release.promise;
    }
    return Promise.resolve(null);
  });
  const tick = f.runs.tick();
  await entered.promise;
  await f.runs.cancel("older");
  release.resolve(null);
  await tick;
  expect(f.runs.get("older")?.state).toBe("cancelled");
  expect(f.runs.get("younger")?.state).toBe("starting");
});

it("rebuilds protection from existing queue timestamps after service restart", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  await f.runs.tick();
  await f.runs.stop();
  queue(f, "younger", 2);
  const again = new RunService({ store: f.store, paths: f.paths, probe: async () => f.resources });
  const internal = again as unknown as {
    launch(id: string): Promise<void>;
    localBlocker(spec: RunSpec): Promise<string | null>;
  };
  vi.spyOn(internal, "launch").mockResolvedValue();
  vi.spyOn(internal, "localBlocker").mockResolvedValue(null);
  try {
    await again.tick();
    expect(again.get("younger")?.queue?.blockedBy[0]?.runId).toBe("older");
    expect(f.store.activeLeases()).toHaveLength(2);
  } finally {
    await again.stop();
  }
});

it.each([
  { cpus: 15, memGB: 1 },
  { cpus: 1, memGB: 56 },
])("protects CPU/RAM capacity as well as GPUs: %j", async (resources) => {
  const f = fixture();
  queue(f, "older", 0, 600_000, { resources: { gpus: 0, ...resources } });
  queue(f, "younger", 0, 0, { resources: { gpus: 0, cpus: 2, memGB: 2 } });
  await f.runs.tick();
  expect(f.runs.get("younger")?.queue?.blockedBy[0]?.runId).toBe("older");
});

it("does not reserve for an ineligible head or override explicit priority", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  queue(f, "higher-priority", 2, 0, { priority: 1 });
  await f.runs.tick();
  expect(f.runs.get("higher-priority")?.state).toBe("starting");
  vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) =>
    spec.name === "older" ? "missing auth" : null,
  );
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("older")?.queue).toBeUndefined();
  expect(f.runs.get("younger")?.state).toBe("starting");
});

it("uses the registered node alias and protects on only one worker", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("no local GPU placement");
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  const worker = {
    name: "worker-alias",
    online: true,
    resources: f.resources,
    leases: f.store.activeLeases(),
    profiles: [],
    datasets: [],
  };
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => undefined });
  queue(f, "older", 18, 600_000);
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("older")?.queue?.protectedOn).toBe("worker-alias");
  expect(f.runs.get("younger")?.queue?.blockedBy).toEqual([
    { node: "worker-alias", runId: "older" },
  ]);
  expect(dispatch).not.toHaveBeenCalled();
  f.runs.setRemote({
    nodes: () => [worker, { ...worker, name: "z-other-worker" }],
    dispatch,
    cancel: async () => undefined,
  });
  await f.runs.tick();
  expect(f.runs.get("older")?.queue?.protectedOn).toBe("worker-alias");
  expect(f.runs.get("younger")).toMatchObject({
    node: "z-other-worker",
    state: "starting",
    remote: true,
  });
  expect(f.runs.get("younger")?.queue).toBeUndefined();
});

it("does not protect unmeasured GPU capacity or block independent CPU work", async () => {
  const f = fixture();
  const gpu = f.resources.gpus[0];
  if (!gpu) throw new Error("missing fixture GPU");
  gpu.memoryReliable = false;
  gpu.available = false;
  gpu.memUsedMiB = 0;
  gpu.externalMemMiB = 0;
  gpu.processes = [];
  queue(f, "unmeasured-gpu", 0, 600_000, { resources: { gpus: 1, cpus: 4, memGB: 1 } });
  queue(f, "cpu-work", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.runs.get("unmeasured-gpu")?.state).toBe("queued");
  expect(f.runs.get("unmeasured-gpu")?.queue?.protectedOn).toBeUndefined();
  expect(f.runs.get("unmeasured-gpu")?.reason).toContain("memory measurement unavailable");
  expect(f.runs.get("cpu-work")?.state).toBe("starting");
});

it("retains unused RAM reservations across scheduling passes while containers are still starting", async () => {
  const f = fixture();
  f.resources.memory.availableGB = 5;
  queue(f, "first-memory", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  await f.runs.tick();
  expect(f.runs.get("first-memory")?.state).toBe("starting");
  queue(f, "later-memory", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  await f.runs.tick();
  expect(f.runs.get("later-memory")?.state).toBe("queued");
  expect(f.runs.get("later-memory")?.reason).toContain("waiting for memory");
});

it("keeps unreported remote RAM reservations across dispatches and later scheduling passes", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("pinned to worker");
  const resources = structuredClone(f.resources);
  resources.memory.availableGB = 5;
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  const worker = {
    name: "worker",
    online: true,
    resources,
    leases: [],
    profiles: [],
    datasets: [],
  };
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => undefined });
  queue(f, "first-remote", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  queue(f, "later-remote", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  await f.runs.tick();
  expect(f.runs.get("first-remote")).toMatchObject({
    state: "starting",
    node: "worker",
    remote: true,
  });
  expect(f.runs.get("later-remote")?.state).toBe("queued");
  await f.runs.tick();
  expect(f.runs.get("later-remote")?.state).toBe("queued");
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("retains remote reservations after execution ends until cleanup is confirmed", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("pinned to worker");
  const resources = structuredClone(f.resources);
  resources.memory.availableGB = 5;
  const worker = {
    name: "worker",
    online: true,
    resources,
    leases: [],
    profiles: [],
    datasets: [],
  };
  f.runs.setRemote({
    nodes: () => [worker],
    dispatch: async () => ({ ok: true }),
    cancel: async () => undefined,
  });
  queue(f, "remote-cleanup", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  await f.runs.tick();
  const ending = f.runs.get("remote-cleanup");
  if (!ending?.lease) throw new Error("missing predicted fixture lease");
  ending.state = "failed";
  ending.cleanup = "failed";
  ending.endedAt = new Date().toISOString();
  f.store.putRun(ending);
  queue(f, "after-cleanup", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
  await f.runs.tick();
  expect(f.runs.get("after-cleanup")?.state).toBe("queued");
  ending.cleanup = "done";
  ending.lease.state = "released";
  f.store.putRun(ending);
  await f.runs.tick();
  expect(f.runs.get("after-cleanup")?.state).toBe("starting");
});
