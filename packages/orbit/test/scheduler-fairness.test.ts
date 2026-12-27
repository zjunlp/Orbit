// Real scheduler/SQLite; synthetic telemetry, lease cleanup and launch are explicit test doubles.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths, writeConfig } from "../src/config/paths.ts";
import {
  type DoctorCheck,
  Lease,
  NodeResources,
  Run,
  type RunSpec,
  SchedulingDecision,
} from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import * as allocation from "../src/resources/allocate.ts";
import * as pressure from "../src/resources/pressure.ts";
import * as cleanupModule from "../src/runs/cleanup.ts";
import type { RemoteNode } from "../src/runs/placement.ts";
import { RunService } from "../src/runs/service.ts";
import { initializeRun } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/runs/cleanup.ts", async (original) => {
  const actual = await original<typeof cleanupModule>();
  return { ...actual, retryCleanup: vi.fn(actual.retryCleanup) };
});

const fixtures: { home: string; store: Store; runs: RunService }[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});
function fixture(maxStarting = 4, database?: ":memory:") {
  const home = mkdtempSync(join(tmpdir(), "orbit-queue-fairness-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(database ?? paths.db);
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
  const probe = vi.fn(async () => resources);
  const runs = new RunService({ store, paths, probe, maxStarting });
  const internal = runs as unknown as {
    launch(id: string): Promise<void>;
    startCheck(spec: RunSpec, here: boolean, candidates: RemoteNode[]): Promise<DoctorCheck>;
    localBlocker(spec: RunSpec): Promise<string | null>;
  };
  vi.spyOn(docker, "removeContainer").mockResolvedValue(true);
  const launch = vi.spyOn(internal, "launch").mockResolvedValue();
  vi.spyOn(internal, "localBlocker").mockResolvedValue(null);
  fixtures.push({ home, store, runs });
  return { home, paths, store, runs, resources, internal, launch, probe };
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
  mkdirSync(f.runs.dirs(run.id).root, { recursive: true });
  initializeRun(f.runs.dirs(run.id), { deferOutput: true });
  f.store.putRun(run);
  return run;
}
it("shows held runs in priority order but excludes them from the start estimate", async () => {
  const f = fixture();
  const auto = queue(f, "auto", 2);
  const held = queue(f, "held", 2, 0, { priority: 1 });
  f.store.putRun({ ...held, placement: { mode: "manual" }, reason: "held" });
  expect((await f.runs.ledger()).queued).toEqual([
    { runId: "held", reason: "held" },
    { runId: "auto", reason: null },
  ]);
  expect((await f.runs.workerLoad()).queued).toBe(2);
  expect((await f.internal.startCheck(auto.spec, true, [])).detail).toContain(
    "1 run(s) already queued",
  );
});

it("shows stopping Runs in the ledger without letting them claim queue capacity", async () => {
  const f = fixture();
  const older = queue(f, "stopping", 18, 600_000);
  const next = queue(f, "next", 2);
  f.store.putRun({
    ...older,
    queue: { protectedOn: "fixture", blockedBy: [] },
    stopRequested: "cancel",
  });
  expect((await f.runs.ledger()).queued.map((q) => q.runId)).toEqual([older.id, next.id]);
  expect(f.store.queueProtection("fixture", next)).toBeNull();
  expect((await f.internal.startCheck(next.spec, true, [])).detail).toContain(
    "1 run(s) already queued",
  );
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith(next.id);
});

it("protects the capacity an older large request needs instead of repeatedly admitting smaller requests", async () => {
  const f = fixture();
  queue(f, "older", 18, 600_000);
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("older")?.state).toBe("queued");
  expect(f.runs.get("younger")?.state).toBe("queued");
  expect(f.store.activeLeases()).toHaveLength(2);
});

it("writes capacity protection only when the reason or claim changes", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockRestore();
  queue(f, "owner", 18, 600_000);
  queue(f, "tail", 2);
  const waiting = (id: string) => f.store.eventsPage(id, { kind: "waiting", limit: 10 });
  for (const [i, error] of [null, "unavailable", null].entries()) {
    f.resources.gpuError = error;
    await f.runs.tick();
    await f.runs.tick();
    expect(f.runs.get("owner")?.queue?.protectedOn).toBe(error ? undefined : "fixture");
    expect(f.runs.get("tail")?.queue?.blockedBy[0]?.runId).toBe(error ? undefined : "owner");
    expect(waiting("owner")).toHaveLength(i + 1);
    expect(waiting("tail")).toHaveLength(i + 1);
  }
  expect(f.launch).not.toHaveBeenCalled();
});

it("still backfills before the waiting grace", async () => {
  const f = fixture();
  queue(f, "older", 18, 1000);
  queue(f, "younger", 2);
  await f.runs.tick();
  expect(f.runs.get("younger")?.state).toBe("starting");
});
it("keeps dispatching while a cleanup retry is slow and never overlaps retries", async () => {
  const f = fixture();
  const slow = Promise.withResolvers<void>();
  vi.mocked(cleanupModule.retryCleanup).mockClear().mockReturnValueOnce(slow.promise);
  await f.runs.tick();
  queue(f, "next", 2);
  await f.runs.tick();
  expect(f.runs.get("next")?.state).toBe("starting");
  expect(cleanupModule.retryCleanup).toHaveBeenCalledOnce();
  slow.resolve();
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
    startCheck(spec: RunSpec, here: boolean, candidates: RemoteNode[]): Promise<DoctorCheck>;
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

it("preflight waits for the same local startup limit as admission", async () => {
  const f = fixture(1);
  queue(f, "preparing", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  const next = queue(f, "next-preparation", 0, 0, {
    resources: { gpus: 0, cpus: 1, memGB: 1 },
  });
  const check = await f.internal.startCheck(next.spec, true, []);
  expect(check).toMatchObject({ ok: true, warn: true });
  expect(check.detail).toContain("at most 1 start at once");
  await f.runs.tick();
  expect(f.runs.get(next.id)?.state).toBe("queued");
});

it("checks the Docker cap for containers and compose without blocking a plain process", async () => {
  const f = fixture();
  writeConfig(f.paths.config, { maxConcurrentDockerRuns: 1 });
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  const first = queue(f, "holder", 0, 0, { resources });
  await f.runs.tick();
  const processSpec = { ...first.spec, backend: "process" as const, image: undefined };
  for (const spec of [first.spec, { ...processSpec, composeProjects: "sequential" as const }]) {
    expect(await f.internal.startCheck(spec, true, [])).toMatchObject({
      ok: true,
      warn: true,
      detail: expect.stringContaining("Docker concurrency (1/1 active"),
    });
  }
  expect(await f.internal.startCheck(processSpec, true, [])).toMatchObject({
    ok: true,
    warn: false,
  });
});

it("counts pending dispatches against the reported worker Docker cap", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  const worker = {
    name: "worker",
    online: true,
    leases: [],
    profiles: [],
    datasets: [],
    resources: {
      ...f.resources,
      admission: {
        starting: 0,
        maxStarting: 4,
        activeDockerRuns: 0,
        maxConcurrentDockerRuns: 1,
        reason: null,
      },
    },
  };
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => {} });
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  queue(f, "first", 0, 1000, { resources });
  const next = queue(f, "next", 0, 0, { resources });
  await f.runs.tick();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(f.runs.get(next.id)?.reason).toContain("Docker concurrency (1/1 active");
  const first = f.runs.get("first");
  if (!first?.lease) throw new Error("missing remote fixture lease");
  f.store.putRun({ ...first, state: "running" });
  await f.runs.tick();
  expect(dispatch).toHaveBeenCalledOnce();
  expect((await f.internal.startCheck(next.spec, false, [worker])).detail).toContain(
    "Docker concurrency (1/1 active",
  );
});

it.each(["startup", "docker", "cpu", "memory"])(
  "bounds ledger reads for a queue blocked by %s",
  async (gate) => {
    const f = fixture(gate === "startup" ? 1 : 4, ":memory:");
    vi.mocked(f.internal.localBlocker).mockRestore();
    if (gate === "cpu") f.resources.cpu.count = 3;
    if (gate === "memory") f.resources.memory.availableGB = 3;
    if (gate === "docker") writeConfig(f.paths.config, { maxConcurrentDockerRuns: 1 });
    const resources = { gpus: 0, cpus: 1, memGB: 1 };
    queue(f, "holder", 0, 1000, { resources });
    f.store.tx(() => {
      for (let i = 0; i < 512; i++) queue(f, `waiting-${i}`, 0, 0, { resources });
    });
    const lists = vi.spyOn(f.store, "listRuns");
    const leases = vi.spyOn(f.store, "activeLeases");
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("holder");
    expect([...f.store.queuedRuns()]).toHaveLength(512);
    expect(lists.mock.calls.length).toBeLessThan(20);
    expect(leases.mock.calls.length).toBeLessThan(10);
    const lookups = vi.spyOn(f.store, "getRun");
    await f.runs.tick();
    expect(lookups.mock.calls.length).toBeLessThan(20);
  },
);

it("reuses matching local denials only until the next lease", async () => {
  const f = fixture(4, ":memory:");
  vi.mocked(f.internal.localBlocker).mockRestore();
  for (let i = 0; i < 64; i++) queue(f, `blocked-${i}`, i % 2 ? 16 : 18, 10_000 - i * 100);
  queue(f, "fits", 2, 2000);
  queue(f, "after", 18, 1000);
  const checks = vi.spyOn(allocation, "allocateRoles");
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("fits");
  expect(checks.mock.calls.length).toBeLessThan(10);
  const before = f.runs.get("blocked-0")?.reason;
  expect(before).toContain("18 GiB reserved");
  expect(f.runs.get("blocked-1")?.reason).toContain("16 GiB reserved");
  expect(f.runs.get("blocked-2")?.reason).toBe(before);
  const after = f.runs.get("after")?.reason;
  expect(after).toContain("18 GiB reserved");
  expect(after).not.toBe(before);
});

it("skips unchanged mature rejections while the live queue head still protects capacity", async () => {
  const f = fixture(4, ":memory:");
  f.resources.cpu.count = 2;
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  queue(f, "head", 0, 800_000, { resources });
  queue(f, "next", 0, 700_000, { resources });
  for (let i = 0; i < 64; i++) queue(f, `tail-${i}`, 0, 600_000, { resources });
  await f.runs.tick();
  const head = f.runs.get("head");
  if (!head?.queue?.protectedOn) throw new Error("missing queue protection");
  const reads = vi.spyOn(f.store, "getRun");
  await f.runs.tick();
  expect(reads.mock.calls.filter(([id]) => id !== "head")).toHaveLength(0);

  vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) => {
    if (spec.name === "next")
      f.store.putRun({ ...head, placement: { mode: "manual" }, queue: undefined, reason: "held" });
    return null;
  });
  await f.runs.tick();
  expect(f.runs.get("next")?.queue?.protectedOn).toBe("fixture");
  expect(f.launch).not.toHaveBeenCalled();
});

it("skips mature local rejections without leases and starts the head when external load clears", async () => {
  const f = fixture(4, ":memory:");
  for (const lease of f.store.activeLeases())
    f.store.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
  f.resources.cpu.count = 2;
  f.resources.cpu.busy = 2;
  const resources = { gpus: 0, cpus: 2, memGB: 1 };
  queue(f, "head", 0, 800_000, { resources });
  queue(f, "next", 0, 700_000, { resources });
  await f.runs.tick();
  expect(f.runs.get("head")?.reason).toMatch(/waiting for CPUs/);
  const reads = vi.spyOn(f.store, "getRun");
  await f.runs.tick();
  expect(reads).not.toHaveBeenCalledWith("next");
  f.resources.cpu.busy = 0;
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("head");
  expect(f.runs.get("next")?.queue?.protectedOn).toBe("fixture");
});

it("bounds admission reads for unavailable hardware and an absent worker", async () => {
  const f = fixture(4, ":memory:");
  vi.mocked(f.internal.localBlocker).mockRestore();
  f.resources.gpuError = "offline";
  const requests = [
    { gpus: 1 },
    { gpus: 0, devices: [{ class: "kvm", count: 1 }] },
    { gpus: 0, node: "worker" },
  ];
  f.store.tx(() => {
    for (let i = 0; i < 300; i++)
      queue(f, `waiting-${i}`, 0, 1000, {
        resources: { cpus: 1, memGB: 1, ...requests[i % requests.length] },
      });
  });
  const leases = vi.spyOn(f.store, "activeLeases");
  await f.runs.tick();
  expect(f.runs.get("waiting-0")?.reason).toContain("GPUs requested but unavailable");
  expect(f.runs.get("waiting-1")?.reason).toContain("kvm device");
  expect(f.runs.get("waiting-2")?.reason).toBe("worker: not available for execution");
  const reads = vi.spyOn(f.store, "getRun");
  const writes = vi.spyOn(f.store, "putRun");
  await f.runs.tick();
  expect(leases.mock.calls.length).toBeLessThan(10);
  expect(reads.mock.calls.length).toBeLessThan(20);
  expect(writes).not.toHaveBeenCalled();
  expect(f.launch).not.toHaveBeenCalled();
});

it("admits independent CPU work and retries a rejected GPU request on the next pass", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockRestore();
  f.resources.gpuError = "offline";
  queue(f, "gpu", 2, 1000);
  queue(f, "cpu", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("cpu");
  expect(f.runs.get("gpu")?.lease).toBeNull();
  f.resources.gpuError = null;
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["cpu", "gpu"]);
  expect(f.runs.get("gpu")?.lease?.gpuIds).toEqual(["GPU-a"]);
});

it("rechecks a worker pin after the worker returns and preserves cancellation while waiting", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockRestore();
  const resources = { node: "worker", gpus: 0, cpus: 1, memGB: 1 };
  queue(f, "cancel", 0, 1000, { resources });
  queue(f, "next", 0, 0, { resources });
  await f.runs.tick();
  await f.runs.cancel("cancel");
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({
    nodes: () => [
      {
        name: "worker",
        online: true,
        resources: f.resources,
        leases: [],
        profiles: [],
        datasets: [],
      },
    ],
    dispatch,
    cancel: async () => {},
  });
  await f.runs.tick();
  expect(f.runs.get("next")).toMatchObject({ state: "starting", remote: true, node: "worker" });
  expect(f.runs.get("cancel")?.state).toBe("cancelled");
  expect(dispatch).toHaveBeenCalledOnce();
  expect(f.launch).not.toHaveBeenCalled();
});

it.each([
  ["manual", -5],
  ["auto", -5],
  ["auto", 10],
] as const)(
  "dispatches the older head during repeated %s placements at priority %i",
  async (mode, priority) => {
    const f = fixture(1);
    queue(f, "head", 0, 600_000, { priority: 10, resources: { cpus: 1, memGB: 1 } });
    const tail = Array.from({ length: 4 }, (_, i) => queue(f, `tail-${i}`, 18, 100, { priority }));
    if (mode === "auto")
      for (const run of tail) f.store.putRun({ ...run, placement: { mode: "manual" } });
    let probesBeforeLease = 0;
    f.probe.mockImplementation(async () => {
      if (!f.launch.mock.calls.length) probesBeforeLease++;
      const next = tail.shift();
      if (next) await f.runs.place(next.id, { mode });
      return f.resources;
    });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("head");
    expect(probesBeforeLease).toBe(1);
    expect(tail).toHaveLength(0);
  },
);

it("reorders the queue before granting a slot when an older request becomes eligible", async () => {
  const f = fixture(1);
  const resources = { cpus: 1, memGB: 1 };
  const older = queue(f, "older", 0, 600_000, { resources });
  f.store.putRun({ ...older, placement: { mode: "manual" } });
  queue(f, "younger", 0, 300_000, { resources });
  f.probe.mockImplementationOnce(async () => {
    await f.runs.place(older.id, { mode: "auto" });
    return f.resources;
  });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("older");
});

it("allows cancellation and placement changes while decoding a single ordered queue", async () => {
  const f = fixture(1, ":memory:");
  const holders = f.store.activeLeases().map((lease) => lease.runId);
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  const head = queue(f, "head", 0, 0, { resources, priority: 3 });
  const held = queue(f, "held", 0, 0, { resources, priority: 2 });
  const next = queue(f, "next", 0, 0, { resources, priority: 1 });
  f.store.tx(() => {
    for (let i = 0; i < 256; i++)
      f.store.putRun({ ...next, id: `tail-${i}`, spec: { ...next.spec, priority: 0 } });
  });
  const tick = f.runs.tick();
  expect(f.probe).not.toHaveBeenCalled();
  const cancellation = f.runs.cancel(head.id);
  f.store.tx(() => {
    f.store.putRun({ ...held, placement: { mode: "manual" } });
    queue(f, "later", 0, 0, { resources, priority: 4 });
  });
  const [cancelled] = await Promise.all([cancellation, tick]);
  expect(cancelled).toMatchObject({ state: "cancelled", cleanup: "done", lease: null });
  expect(f.launch).toHaveBeenCalledExactlyOnceWith(next.id);
  expect(f.runs.get(held.id)).toMatchObject({ state: "queued", lease: null });
  expect(f.runs.get("later")).toMatchObject({ state: "queued", lease: null });
  expect(
    f.store
      .activeLeases()
      .map((lease) => lease.runId)
      .sort(),
  ).toEqual([...holders, next.id].sort());
});

it("offers a slot freed during a long scan to the priority head before the tail", async () => {
  const f = fixture(1, ":memory:");
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  queue(f, "holder", 0, 1000, { resources });
  await f.runs.tick();
  const holder = f.runs.get("holder");
  if (!holder) throw new Error("missing fixture holder");
  f.store.tx(() => {
    for (let i = 0; i < 256; i++) queue(f, `head-${i}`, 0, 0, { resources, priority: 1 });
    queue(f, "tail", 0, 0, { resources });
  });
  const released = new Promise<void>((resolve) => {
    setImmediate(() => {
      f.store.putRun({ ...holder, state: "running" });
      resolve();
    });
  });
  await Promise.all([released, f.runs.tick()]);
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["holder", "head-0"]);
  expect(f.runs.get("tail")?.state).toBe("queued");
});

it("rechecks the live Docker cap after asynchronous eligibility", async () => {
  const f = fixture();
  const resources = { gpus: 0, cpus: 1, memGB: 1 };
  queue(f, "holder", 0, 1000, { resources });
  await f.runs.tick();
  queue(f, "later", 0, 0, { resources });
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    writeConfig(f.paths.config, { maxConcurrentDockerRuns: 1 });
    return null;
  });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("holder");
  expect(f.runs.get("later")?.reason).toContain("Docker concurrency (1/1 active");
});

it("preflight waits on a nearly full disk even when CPU, RAM and GPUs fit", async () => {
  const f = fixture();
  f.resources.disk.freeGB = 4;
  const next = queue(f, "disk-wait", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  const check = await f.internal.startCheck(next.spec, true, []);
  expect(check).toMatchObject({ ok: true, warn: true });
  expect(check.detail).toContain("under 5 GB");
  await f.runs.tick();
  expect(f.runs.get(next.id)?.state).toBe("queued");
});

it("skips a worker with a nearly full disk in preflight and actual placement", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  const resources = structuredClone(f.resources);
  resources.disk.freeGB = 4;
  const workers = [
    { name: "a-full", resources, leases: [], profiles: [], datasets: [], online: true },
    {
      name: "b-ready",
      resources: structuredClone(f.resources),
      leases: [],
      profiles: [],
      datasets: [],
      online: true,
    },
  ];
  f.runs.setRemote({
    nodes: () => workers,
    dispatch: async () => ({ ok: true }),
    cancel: async () => {},
  });
  const next = queue(f, "remote-disk-wait", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  const check = await f.internal.startCheck(next.spec, false, workers);
  expect(check.detail).toContain("b-ready");
  await f.runs.tick();
  expect(f.runs.get(next.id)?.node).toBe("b-ready");
});

it("honors worker startup limits and unreported dispatches across scheduling passes", async () => {
  const f = fixture();
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  const resources = Object.assign(structuredClone(f.resources), {
    admission: { starting: 0, maxStarting: 1, reason: null },
  });
  const worker = {
    name: "worker",
    resources,
    leases: [],
    profiles: [],
    datasets: [],
    online: true,
  };
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => {} });
  queue(f, "first-startup", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  const later = queue(f, "later-startup", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.runs.get(later.id)?.state).toBe("queued");
  await f.runs.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  const check = await f.internal.startCheck(later.spec, false, [worker]);
  expect(check).toMatchObject({ ok: true, warn: true });
  expect(check.detail).toContain("at most 1 start at once");
});

async function occupiedWorker() {
  const f = fixture(4, ":memory:");
  const worker = {
    name: "worker",
    resources: {
      ...structuredClone(f.resources),
      admission: { starting: 0, maxStarting: 1, reason: null },
    },
    leases: [],
    profiles: [],
    datasets: [],
    online: true,
  };
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => {} });
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  const spec = { resources: { gpus: 0, cpus: 1, memGB: 1, node: worker.name } };
  queue(f, "preparing", 0, 2000, spec);
  await f.runs.tick();
  const pending = f.runs.get("preparing");
  if (!pending?.remote || !pending.lease) throw new Error("missing worker placement");
  return { ...f, spec, worker, pending, dispatch };
}

it("reads unchanged remote leases once per pass and skips local winners", async () => {
  const f = await occupiedWorker();
  const mirrors = vi.spyOn(f.store, "activeRemoteLeases");
  vi.mocked(f.internal.localBlocker).mockResolvedValueOnce(null);
  queue(f, "local", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("local");
  expect(mirrors).not.toHaveBeenCalled();
  for (let i = 0; i < 80; i++) queue(f, `remote-${i}`, 0, 0, f.spec);
  await f.runs.tick();
  await f.runs.tick();
  expect(mirrors).toHaveBeenCalledTimes(2);
  expect(f.runs.get("remote-79")?.reason).toContain("at most 1 start at once");
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});

it("refreshes a busy worker's mirror when an earlier startup finishes within a pass", async () => {
  const f = await occupiedWorker();
  queue(f, "before", 0, 1000, f.spec);
  queue(f, "after", 0, 0, f.spec);
  vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) => {
    if (spec.name === "after") f.store.putRun({ ...f.pending, state: "running" });
    return "remote only";
  });
  await f.runs.tick();
  expect(f.runs.get("before")?.reason).toContain("at most 1 start at once");
  expect(f.runs.get("after")).toMatchObject({ state: "starting", node: "worker" });
  expect(f.dispatch).toHaveBeenCalledTimes(2);
});

it("checks newly reserved worker capacity before dispatch even without a new heartbeat", async () => {
  const f = await occupiedWorker();
  f.worker.resources.admission.maxStarting = 2;
  const runId = "unreported";
  if (!f.pending.lease) throw new Error("missing fixture lease");
  f.store.putRun({
    ...f.pending,
    id: runId,
    lease: { ...f.pending.lease, id: `lease-${runId}`, runId },
  });
  queue(f, "before", 0, 1000, {
    resources: { ...f.spec.resources, cpus: f.worker.resources.cpu.count },
  });
  queue(f, "after", 0, 0, f.spec);
  vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) => {
    if (spec.name === "after")
      f.store.putSync({
        runId,
        node: f.worker.name,
        eventSeq: 0,
        confirmed: false,
        cancel: false,
        done: false,
      });
    return "remote only";
  });
  await f.runs.tick();
  expect(f.runs.get("before")?.reason).toContain("waiting for CPUs");
  expect(f.runs.get("after")?.reason).toContain("at most 2 start at once");
  expect(f.dispatch).toHaveBeenCalledTimes(1);
});

it("updates startup capacity from current local state even when hardware telemetry is cached", async () => {
  const f = fixture(1);
  expect((await f.runs.resources()).admission).toMatchObject({
    starting: 0,
    maxStarting: 1,
    reason: null,
  });
  queue(f, "local-preparation", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect((await f.runs.resources()).admission).toMatchObject({ starting: 1, maxStarting: 1 });
  const run = f.runs.get("local-preparation");
  if (!run) throw new Error("missing fixture run");
  f.store.putRun({ ...run, state: "running" });
  expect((await f.runs.resources()).admission).toMatchObject({
    starting: 0,
    maxStarting: 1,
    reason: null,
  });
});

it("places on another worker while the first prepares environments, without counting remote work as local startup", async () => {
  const f = fixture(1);
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  const worker = (name: string, starting: number) => ({
    name,
    online: true,
    leases: [],
    profiles: [],
    datasets: [],
    resources: Object.assign(structuredClone(f.resources), {
      admission: { starting, maxStarting: 1, reason: null },
    }),
  });
  const workers = [worker("a-busy", 1), worker("b-ready", 0)];
  f.runs.setRemote({
    nodes: () => workers,
    dispatch: async () => ({ ok: true }),
    cancel: async () => {},
  });
  const first = queue(f, "remote-preparation", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  expect((await f.internal.startCheck(first.spec, false, workers)).detail).toContain("b-ready");
  await f.runs.tick();
  const placed = f.runs.get(first.id);
  expect(placed?.node).toBe("b-ready");
  expect((await f.runs.resources()).admission?.starting).toBe(0);
  if (!placed) throw new Error("missing fixture run");
  f.store.putRun({ ...placed, state: "running" });
  const next = queue(f, "after-preparation", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.runs.get(next.id)).toMatchObject({ node: "b-ready", state: "starting" });
});

it.each([
  {
    kind: "GPU availability",
    change: (r: NodeResources) => {
      r.gpuError = "temporarily unavailable";
    },
    reason: "GPUs requested but unavailable",
  },
  {
    kind: "GPU memory",
    change: (r: NodeResources) => {
      const card = r.gpus[0];
      if (!card) throw new Error("Missing fixture GPU");
      card.memUsedMiB = 23500;
      card.externalMemMiB = 23500;
    },
    reason: "GPU memory",
  },
  {
    kind: "CPU",
    change: (r: NodeResources) => {
      r.cpu.busy = 16;
    },
    reason: "CPUs",
  },
  {
    kind: "RAM",
    change: (r: NodeResources) => {
      r.memory.availableGB = 0.5;
    },
    reason: "memory",
  },
  {
    kind: "disk",
    change: (r: NodeResources) => {
      r.disk.freeGB = 4;
    },
    reason: "host protection",
  },
])(
  "uses a fresh $kind report received during asynchronous eligibility checks",
  async ({ change, reason }) => {
    const f = fixture();
    const request = queue(f, "changed-capacity", 2);
    vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
      change(f.resources);
      await f.runs.resources(true);
      return null;
    });
    await f.runs.tick();
    expect(f.runs.get(request.id)?.state).toBe("queued");
    expect(f.runs.get(request.id)?.reason).toContain(reason);
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.store.activeLeases()).toHaveLength(2);
  },
);

it.each(["offline", "memory", "removed"])(
  "uses a fresh worker view when it becomes %s during an await",
  async (change) => {
    const f = fixture();
    const worker = {
      name: "worker",
      online: true,
      resources: structuredClone(f.resources),
      leases: [],
      profiles: [],
      datasets: [],
    };
    worker.resources.gpus = [];
    let nodes = [worker];
    const dispatch = vi.fn(async () => ({ ok: true as const }));
    f.runs.setRemote({ nodes: () => nodes, dispatch, cancel: async () => undefined });
    queue(f, "remote-changing", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 3 } });
    vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
      nodes =
        change === "removed"
          ? []
          : [
              {
                ...worker,
                online: change !== "offline",
                resources: {
                  ...worker.resources,
                  memory: { ...worker.resources.memory, availableGB: change === "memory" ? 1 : 60 },
                },
              },
            ];
      return "remote only";
    });
    await f.runs.tick();
    expect(f.runs.get("remote-changing")?.state).toBe("queued");
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it("uses startup slots released during an eligibility await in the same scheduling pass", async () => {
  const f = fixture(2);
  const preparing = queue(f, "preparing-before-pass", 0, 1000, {
    resources: { gpus: 0, cpus: 1, memGB: 1 },
  });
  await f.runs.tick();
  expect(f.runs.get(preparing.id)?.state).toBe("starting");
  queue(f, "first-new", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  queue(f, "second-new", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    const run = f.runs.get(preparing.id);
    if (!run) throw new Error("Missing fixture Run");
    f.store.putRun({ ...run, state: "running" });
    return null;
  });
  await f.runs.tick();
  expect(f.runs.get("first-new")?.state).toBe("starting");
  expect(f.runs.get("second-new")?.state).toBe("starting");
});

it("admits a shared request when a fresh report shows capacity returned during eligibility checks", async () => {
  const f = fixture();
  const card = f.resources.gpus[0];
  if (!card) throw new Error("Missing fixture GPU");
  card.memUsedMiB = 23500;
  card.externalMemMiB = 23500;
  queue(f, "capacity-returned", 2);
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    card.memUsedMiB = 16384;
    card.externalMemMiB = 16384;
    await f.runs.resources(true);
    return null;
  });
  await f.runs.tick();
  expect(f.runs.get("capacity-returned")?.state).toBe("starting");
  expect(f.launch).toHaveBeenCalledOnce();
});

it("uses a fresh mirror when a remote startup finishes during eligibility checks", async () => {
  const f = fixture();
  const worker = {
    name: "worker",
    online: true,
    resources: Object.assign(structuredClone(f.resources), {
      admission: { starting: 0, maxStarting: 1, reason: null },
    }),
    leases: [],
    profiles: [],
    datasets: [],
  };
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => undefined });
  vi.mocked(f.internal.localBlocker).mockResolvedValue("remote only");
  queue(f, "remote-preparing", 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.runs.get("remote-preparing")).toMatchObject({ state: "starting", remote: true });
  queue(f, "remote-next", 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    const run = f.runs.get("remote-preparing");
    if (!run) throw new Error("Missing fixture Run");
    f.store.putRun({ ...run, state: "running" });
    return "remote only";
  });
  await f.runs.tick();
  expect(f.runs.get("remote-next")).toMatchObject({ state: "starting", node: "worker" });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("keeps a cancellation received while refreshing after eligibility checks", async () => {
  const f = fixture();
  queue(f, "cancel-after-eligibility", 2);
  const resources = f.runs.resources.bind(f.runs);
  let checked = false;
  let cancelled = false;
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    checked = true;
    return null;
  });
  vi.spyOn(f.runs, "resources").mockImplementation(async (force) => {
    if (checked && !cancelled) {
      cancelled = true;
      await f.runs.cancel("cancel-after-eligibility");
    }
    return resources(force);
  });
  await f.runs.tick();
  expect(cancelled).toBe(true);
  expect(f.runs.get("cancel-after-eligibility")).toMatchObject({
    state: "cancelled",
    cleanup: "done",
    lease: null,
  });
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.store.activeLeases()).toHaveLength(2);
});

it("shares one hardware probe across a fast queue while accounting for each new lease", async () => {
  const f = fixture(2);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  for (let i = 0; i < 6; i++)
    queue(f, `cached-queue-${i}`, 0, 0, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect(f.probe).toHaveBeenCalledOnce();
  expect(f.launch).toHaveBeenCalledTimes(2);
  expect(f.runs.get("cached-queue-2")?.reason).toContain("at most 2 start at once");
  expect(f.store.activeLeases()).toHaveLength(4);
});

it("refreshes expired measurements after a slow eligibility check without an API refresh", async () => {
  const f = fixture();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  queue(f, "slow-eligibility", 2);
  vi.mocked(f.internal.localBlocker).mockImplementation(async () => {
    f.resources.cpu.busy = 16;
    clock.mockReturnValue(now + 2100);
    return null;
  });
  await f.runs.tick();
  expect(f.probe).toHaveBeenCalledTimes(2);
  expect(f.runs.get("slow-eligibility")).toMatchObject({
    state: "queued",
    reason: expect.stringContaining("CPUs"),
    lease: null,
  });
  expect(f.launch).not.toHaveBeenCalled();
});

it.each([false, true])(
  "backfills a distinct device while protection overlaps an active device lease (multiple roles: %s)",
  async (multipleRoles) => {
    const f = fixture();
    const paths = ["/dev/ttyUSB0", "/dev/ttyUSB1", ...(multipleRoles ? ["/dev/ttyUSB2"] : [])];
    f.resources.devices = [
      { class: "serial", count: paths.length, paths, exclusive: false, shared: false },
    ];
    const holder = f.store.activeLeases().find((lease) => lease.runId === "holder-a");
    if (!holder?.roles[0]) throw new Error("Missing fixture lease");
    holder.roles[0].devices = [{ class: "serial", count: 1, paths: [paths[0] as string] }];
    f.store.putLease(holder);
    queue(f, "older-device", 18, 600_000, {
      devices: [{ class: "serial", count: 1 }],
      ...(multipleRoles
        ? {
            services: [
              {
                name: "sensor",
                role: "sensor",
                image: "fixture",
                devices: [{ class: "serial", count: 1 }],
              },
            ],
          }
        : {}),
    });
    queue(f, "independent-device", 0, 0, {
      resources: { gpus: 0, cpus: 1, memGB: 1 },
      devices: [{ class: "serial", count: 1 }],
    });
    await f.runs.tick();
    expect(f.runs.get("older-device")?.queue?.protectedOn).toBe("fixture");
    const independent = f.runs.get("independent-device");
    expect(independent?.state).toBe("starting");
    expect(independent?.lease?.roles[0]?.devices[0]?.paths).toEqual([paths.at(-1)]);
    expect(independent?.queue).toBeUndefined();
    expect(f.store.activeLeases()).toHaveLength(3);
    const card = f.resources.gpus[0];
    if (!card) throw new Error("Missing fixture GPU");
    for (const lease of f.store.activeLeases().filter((lease) => lease.runId.startsWith("holder-")))
      f.store.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
    card.processes = [];
    card.memUsedMiB = 4096;
    card.externalMemMiB = 4096;
    await f.runs.tick();
    const older = f.runs.get("older-device");
    expect(older?.state).toBe("starting");
    expect(
      older?.lease?.roles.flatMap((role) => role.devices.flatMap((device) => device.paths)),
    ).toEqual(paths.slice(0, -1));
    expect(f.launch).toHaveBeenCalledTimes(2);
  },
);

// Lifecycle and telemetry are doubled; this exercises the real scheduler and lease store.
it("applies a live Docker cap, retains cleanup holders and admits process controllers", async () => {
  const f = fixture(64);
  f.resources.cpu.count = 128;
  f.resources.memory = { totalGB: 128, availableGB: 120 };
  writeConfig(f.paths.config, { maxConcurrentDockerRuns: 20 });
  for (let i = 0; i < 41; i++)
    queue(f, `docker-${i}`, 0, 1000, { resources: { gpus: 0, cpus: 1, memGB: 1 } });
  await f.runs.tick();
  expect((await f.runs.resources()).admission).toMatchObject({
    activeDockerRuns: 20,
    maxConcurrentDockerRuns: 20,
  });
  const waiting = [...f.store.queuedRuns()];
  expect(waiting).toHaveLength(21);
  expect(waiting[0]?.reason).toMatch(/Docker concurrency/);
  expect(f.runs.events(waiting[0]?.id ?? "")).toContainEqual(
    expect.objectContaining({
      kind: "waiting",
      message: expect.stringContaining("Docker concurrency"),
    }),
  );
  const holder = f.store.listRuns().find((r) => r.state === "starting");
  if (!holder) throw new Error("missing fixture holder");
  // The holder's failed cleanup is not retried here: it keeps its lease.
  vi.mocked(cleanupModule.retryCleanup).mockResolvedValue();
  f.store.putRun({ ...holder, state: "failed", cleanup: "failed" });
  await f.runs.tick();
  expect([...f.store.queuedRuns()]).toHaveLength(21);
  queue(f, "controller", 0, 1000, {
    backend: "process",
    image: undefined,
    resources: { gpus: 0, cpus: 1, memGB: 1 },
  });
  await f.runs.tick();
  expect(f.runs.get("controller")?.state).toBe("starting");
  expect((await f.runs.resources()).admission?.activeDockerRuns).toBe(20);
  writeConfig(f.paths.config, { maxConcurrentDockerRuns: 40 });
  await f.runs.tick();
  expect((await f.runs.resources()).admission?.activeDockerRuns).toBe(40);
  expect([...f.store.queuedRuns()]).toHaveLength(1);
  const lease = f.store.activeLeases().find((l) => l.runId === holder.id);
  if (!lease) throw new Error("missing fixture lease");
  f.store.putLease({ ...lease, state: "released", releasedAt: new Date().toISOString() });
  f.store.putRun({ ...holder, state: "failed", cleanup: "done" });
  await f.runs.tick();
  expect([...f.store.queuedRuns()]).toHaveLength(0);
  expect((await f.runs.resources()).admission?.activeDockerRuns).toBe(40);
});

function withPolicy(policy: string, maxStarting = 1) {
  vi.stubEnv("ORBIT_SCHEDULING_POLICY", policy);
  try {
    return fixture(maxStarting);
  } finally {
    vi.unstubAllEnvs();
  }
}
const hinted = (chain: string, gapMs: number) => ({
  workload: { chain, batch: "0", solveMs: 100, verifyMs: 15, next: { gapMs, workMs: 10 } },
  resources: { cpus: 1, memGB: 1 },
});
const timedWork = (chain: string, solveMs: number, node?: string) => ({
  resources: { cpus: 1, memGB: 1, node },
  workload: { chain, batch: "0", solveMs },
});

it.each(["ordinary barrier", "worker pin"])(
  "keeps the feedback head moving during unrelated releases behind a %s",
  async (mode) => {
    const f = withPolicy("sjf-cp");
    queue(f, "head", 0, 5000, timedWork("a", 1000));
    if (mode === "ordinary barrier")
      queue(f, "ordinary", 0, 4000, { resources: { cpus: 1, memGB: 1 } });
    const tail = Array.from({ length: 4 }, (_, i) => {
      const work = timedWork("b", 100, mode === "worker pin" ? "worker" : undefined);
      const run = queue(f, `tail-${i}`, 0, 1000, work);
      f.store.putRun({ ...run, placement: { mode: "manual" } });
      return run.id;
    });
    let probes = 0;
    f.probe.mockImplementation(async () => {
      if (!f.launch.mock.calls.length) probes++;
      const next = tail.shift();
      if (next) await f.runs.place(next, { mode: "auto" });
      return f.resources;
    });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("head");
    expect(probes).toBe(1);
    expect(tail).toHaveLength(0);
  },
);

it.each([
  ["peer", 3000, 0, "released"],
  ["sibling", 1000, -1, "other"],
] as const)(
  "reranks when a held %s joins the feedback decision",
  async (chain, age, priority, winner) => {
    const f = withPolicy("sjf-cp");
    queue(f, "head", 0, 5000, timedWork("a", 1000));
    queue(f, "other", 0, 4000, timedWork("b", 2000));
    queue(f, "ordinary", 0, 2000, { resources: { cpus: 1, memGB: 1 } });
    const released = queue(f, "released", 0, age, {
      ...timedWork(chain === "peer" ? "c" : "a", chain === "peer" ? 100 : 60_000),
      priority,
    });
    f.store.putRun({ ...released, placement: { mode: "manual" } });
    f.probe.mockImplementationOnce(async () => {
      await f.runs.place(released.id, { mode: "auto" });
      return f.resources;
    });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(winner);
  },
);

it.each(["hold", "stop"])("reranks after a %s removes an ordinary queue barrier", async (mode) => {
  const f = withPolicy("sjf-cp");
  queue(f, "head", 0, 3000, timedWork("a", 1000));
  queue(f, "ordinary", 0, 2000, { resources: { cpus: 1, memGB: 1 } });
  queue(f, "short", 0, 1000, timedWork("b", 100));
  f.probe.mockImplementationOnce(async () => {
    if (mode === "hold") await f.runs.place("ordinary", { mode: "manual" });
    else f.runs.markQueuedStops(["ordinary"]);
    return f.resources;
  });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("short");
});

it.each(["fifo", "caas-adapted", "feedback-first", "lookahead"])(
  "shares adaptive admission and leaves registered leases intact for %s",
  async (policy) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const signals = vi.spyOn(pressure, "readPressure").mockResolvedValue({});
    vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "1");
    vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "1");
    const f = withPolicy(policy, 6);
    writeConfig(f.paths.config, { maxConcurrentDockerRuns: 3 });
    for (let i = 0; i < 6; i++)
      queue(f, `work-${i}`, 0, 1000 - i, {
        ...hinted(`chain-${i}`, 20),
        tags: { bench: "test", phase: "solve" },
      });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledTimes(1);
    const [id] = f.launch.mock.calls[0] ?? [];
    if (!id) throw new Error("expected a lease");
    const holder = f.store.getRun(id);
    if (!holder?.lease) throw new Error("missing lease");
    f.runs.observeEvaluation?.(id, true); // unstarted
    f.runs.observeEvaluation?.("missing", false);
    f.store.putRun({ ...holder, startedAt: new Date(now).toISOString(), state: "running" });
    f.runs.observeEvaluation?.(id, true);
    clock.mockReturnValue(now + 60_000);
    const before = await f.runs.resources(true);
    expect(before.admission?.adaptive).toEqual({
      initial: 1,
      ceiling: 3,
      limit: 1,
      step: 4,
      windowSec: 60,
    });
    expect(signals).not.toHaveBeenCalled();
    await f.runs.tick();
    expect(signals).toHaveBeenCalledTimes(1);
    expect(f.launch).toHaveBeenCalledTimes(3);
    const second = f.launch.mock.calls[1]?.[0] ?? "";
    const event = f.store.events(second).find((e) => e.kind === "scheduling");
    expect(SchedulingDecision.parse(JSON.parse(event?.message ?? "{}"))).toMatchObject({
      policy,
      slots: 3,
      adaptive: {
        limit: 3,
        ceiling: 3,
        last: {
          reason: "grow",
          validTrials: 1,
          invalidTrials: 0,
          metric: "trials",
          activeDockerRuns: 1,
        },
      },
    });
    signals.mockResolvedValue({ waiting: 2, latencyMs: 120 });
    clock.mockReturnValue(now + 120_000);
    await f.runs.tick();
    await f.runs.tick();
    expect(signals).toHaveBeenCalledTimes(2);
    expect((await f.runs.resources()).admission).toMatchObject({
      activeDockerRuns: 3,
      maxConcurrentDockerRuns: 2,
      maxStarting: 6,
      adaptive: { limit: 2, last: { from: 3, to: 2, waiting: 2, reason: "inference-queue" } },
    });
    expect([...f.store.queuedRuns()]).toHaveLength(3);
    expect(f.launch).toHaveBeenCalledTimes(3);
    writeConfig(f.paths.config, { maxConcurrentDockerRuns: 1 });
    await f.runs.tick();
    expect((await f.runs.resources()).admission).toMatchObject({
      activeDockerRuns: 3,
      adaptive: { limit: 1, ceiling: 1 },
    });
    expect(f.launch).toHaveBeenCalledTimes(3);
  },
);

it("keeps an active Docker window across an empty queue and counts a leased start failure", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  vi.spyOn(pressure, "readPressure").mockResolvedValue({});
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "1");
  vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "1");
  const f = withPolicy("fifo", 3);
  queue(f, "starting", 0, 1000, hinted("first", 1));
  await f.runs.tick();
  expect([...f.store.queuedRuns()]).toHaveLength(0);
  await f.runs.tick();
  f.runs.observeEvaluation?.("starting", false);
  queue(f, "queued", 0, 0, hinted("second", 1));
  await f.runs.tick();
  clock.mockReturnValue(now + 60_000);
  await f.runs.tick();
  expect((await f.runs.resources()).admission?.adaptive?.last).toMatchObject({
    invalidTrials: 1,
    reason: "invalid",
    to: 1,
  });
});

it("preserves child OOM evidence on the last cleanup of a successful Run", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  vi.spyOn(pressure, "readPressure").mockResolvedValue({});
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "1");
  const f = withPolicy("fifo", 4);
  queue(f, "holder", 0, 1000, hinted("first", 1));
  await f.runs.tick();
  const holder = f.store.getRun("holder");
  if (!holder?.lease) throw new Error("expected a lease");
  const releasedAt = new Date(now + 1000).toISOString();
  const lease: Lease = { ...holder.lease, state: "released", releasedAt };
  const finished = Run.parse({
    ...holder,
    state: "succeeded",
    startedAt: holder.lease.createdAt,
    endedAt: releasedAt,
    lease,
    cleanup: "done",
    usage: {
      samples: 1,
      peakMemGB: 1,
      peakCpus: 1,
      meanCpus: 1,
      peakGpuMemGB: null,
      oomKills: 2,
      oomKilled: false,
    },
  });
  const lifecycle = f.runs as unknown as { save(run: Run, kind: string): void };
  f.store.tx(() => {
    f.store.putLease(lease);
    lifecycle.save(finished, "cleanup");
  });
  await f.runs.tick();
  clock.mockReturnValue(now + 60_000);
  queue(f, "next", 0, 0, hinted("second", 1));
  await f.runs.tick();
  expect((await f.runs.resources()).admission?.adaptive?.last).toMatchObject({
    completedRuns: 1,
    ooms: 1,
    reason: "oom",
    from: 8,
    to: 6,
  });
});

it("compares only feasible peers and rechecks hard constraints after ranking", async () => {
  const f = withPolicy("feedback-first");
  queue(f, "tail", 0, 4000, hinted("a", 100));
  queue(f, "winner", 0, 3000, hinted("b", 1000));
  queue(f, "blocked", 0, 2000, hinted("c", 10000));
  queue(f, "oversize", 0, 1000, { ...hinted("d", 20000), resources: { cpus: 15, memGB: 1 } });
  const calls = vi
    .mocked(f.internal.localBlocker)
    .mockImplementation(async (spec) => (spec.name === "blocked" ? "blocked" : null));
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("winner");
  expect(calls.mock.calls.filter(([spec]) => spec.name === "winner")).toHaveLength(2);
  const e = f.store.events("winner").find((x) => x.kind === "scheduling");
  expect(JSON.parse(e?.message ?? "{}")).toMatchObject({
    policy: "feedback-first",
    id: "winner",
    feasibleRuns: 2,
    feasibleChains: 2,
    choices: { fifo: "tail" },
  });
});

it.each([
  ["manual", 0, 0],
  ["cancel", -1, 0],
  ["manual", 0, 32],
  ["cancel", -1, 32],
] as const)(
  "excludes a sibling marked %s during the probe (priority %i, %i unrelated Runs)",
  async (change, priority, unrelated) => {
    const f = withPolicy("sjf-cp");
    const work = (chain: string, solveMs: number) => ({
      resources: { cpus: 1, memGB: 1 },
      workload: { chain, batch: "0", solveMs },
    });
    queue(f, "short", 0, 3000, work("a", 1000));
    queue(f, "other", 0, 2000, work("b", 2000));
    queue(f, "sibling", 0, 1000, { ...work("a", 60_000), priority });
    for (let i = 0; i < unrelated; i++) queue(f, `other-${i}`, 1, 0, { priority: -2 });
    const scans = vi.spyOn(f.store, "dispatchIds");
    f.probe.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (change === "manual") await f.runs.place("sibling", { mode: "manual" });
      else f.runs.markQueuedStops(["sibling"]);
      return f.resources;
    });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("short");
    expect(scans).toHaveBeenCalledTimes(unrelated ? 0 : 1);
    const event = f.store.events("short").find((e) => e.kind === "scheduling");
    expect(JSON.parse(event?.message ?? "{}")).toMatchObject({
      feasibleRuns: 2,
      feasibleChains: 2,
    });
  },
);

function addFeedbackWorker(f: ReturnType<typeof fixture>) {
  const worker = {
    name: "worker",
    online: true,
    resources: f.resources,
    leases: [],
    profiles: [],
    datasets: [],
  };
  f.runs.setRemote({
    nodes: () => [worker],
    dispatch: async () => ({ ok: true }),
    cancel: async () => {},
  });
}

it.each(["manual", "stop", "cancel", "worker"] as const)(
  "drops a sibling moved to %s during the winner's final check",
  async (change) => {
    const f = withPolicy("sjf-cp");
    addFeedbackWorker(f);
    for (const [id, chain, solveMs, priority] of [
      ["short", "a", 1000, 0],
      ["other", "b", 2000, 0],
      ["sibling", "a", 60_000, -1],
    ] as const) {
      const run = queue(f, id, 0, solveMs, {
        priority,
        resources: { cpus: 1, memGB: 1 },
        workload: { chain, batch: "0", solveMs },
      });
      f.store.putRun({ ...run, placement: { mode: "target", node: "fixture" } });
    }
    let checks = 0;
    vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) => {
      if (spec.name === "other" && ++checks === 2) {
        if (change === "stop") f.runs.markQueuedStops(["sibling"]);
        else if (change === "cancel") await f.runs.cancel("sibling");
        else if (change === "manual") await f.runs.place("sibling", { mode: "manual" });
        else await f.runs.place("sibling", { mode: "target", node: "worker" });
      }
      return null;
    });
    await f.runs.tick();
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("short");
  },
);

it.each(["resource probe", "peer check"] as const)(
  "leaves a sibling moved to a worker during a %s out of local feedback",
  async (when) => {
    const f = withPolicy("sjf-cp");
    addFeedbackWorker(f);
    const work = (chain: string, solveMs: number) => ({
      resources: { cpus: 1, memGB: 1 },
      workload: { chain, batch: "0", solveMs },
    });
    for (const run of [
      queue(f, "short", 0, 3000, work("a", 1000)),
      queue(f, "other", 0, 2000, work("b", 2000)),
      queue(f, "sibling", 0, 1000, work("a", 60_000)),
    ])
      f.store.putRun({ ...run, placement: { mode: "target", node: "fixture" } });
    const move = async () => {
      await Promise.resolve();
      await f.runs.place("sibling", { mode: "target", node: "worker" });
    };
    if (when === "resource probe")
      f.probe.mockImplementationOnce(async () => {
        await move();
        return f.resources;
      });
    else
      vi.mocked(f.internal.localBlocker).mockImplementationOnce(async () => {
        await move();
        return null;
      });
    await f.runs.tick();
    expect(f.runs.get("sibling")?.lease?.node).toBe("worker");
    expect(f.launch).toHaveBeenCalledExactlyOnceWith("short");
    const event = f.store.events("short").find((e) => e.kind === "scheduling");
    expect(JSON.parse(event?.message ?? "{}")).toMatchObject({
      feasibleRuns: 2,
      feasibleChains: 2,
    });
  },
);

it.each([
  ["fixture", "b", 3],
  ["worker", "a", 2],
] as const)(
  "counts a manually placed sibling on %s only when it holds a local lease",
  async (node, winner, slots) => {
    const f = withPolicy("sjf-cp", 2);
    vi.mocked(f.internal.localBlocker).mockRestore();
    addFeedbackWorker(f);
    const resources = { cpus: 1, memGB: 1 };
    const sibling = queue(f, "sibling", 0, 3000, {
      resources,
      workload: { chain: "a", batch: "0", solveMs: 60000 },
    });
    await f.runs.place(sibling.id, { mode: "target", node });
    await f.runs.tick();
    expect(f.runs.get(sibling.id)?.lease?.node).toBe(node);
    expect(f.runs.get(sibling.id)?.spec.resources.node).toBeUndefined();
    f.launch.mockClear();

    for (const [chain, solveMs] of [
      ["a", 1000],
      ["b", 2000],
    ] as const)
      queue(f, chain, 0, 3000 - solveMs, {
        resources: { ...resources, node: "fixture" },
        workload: { chain, batch: "0", solveMs },
      });
    await f.runs.tick();
    expect(f.launch.mock.calls[0]?.[0]).toBe(winner);
    const event = f.store.events(winner).find((e) => e.kind === "scheduling");
    expect(SchedulingDecision.parse(JSON.parse(event?.message ?? "{}"))).toMatchObject({
      slots,
      feasibleRuns: 2,
      choices: { fifo: "a", "sjf-cp": winner },
    });
  },
);

it("ranks feasible Runs by total current work across batches despite conflicting forecasts", async () => {
  const f = withPolicy("online-lpt");
  const first = hinted("a", 1);
  first.workload.solveMs = 140;
  queue(f, "first", 0, 4000, first);
  queue(f, "sibling", 0, 3000, hinted("a", 2));
  queue(f, "longest", 0, 2000, {
    ...hinted("b", 1),
    tags: { phase: "solve", verification: "orbit:separate", batch_size: "3" },
  });
  queue(f, "oversize", 0, 1000, {
    workload: { chain: "b", batch: "0", solveMs: 1000 },
    resources: { cpus: 15, memGB: 1 },
  });
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("longest");
  const event = f.store.events("longest").find((e) => e.kind === "scheduling");
  const decision = JSON.parse(event?.message ?? "{}");
  expect(decision).toMatchObject({
    policy: "online-lpt",
    feasibleRuns: 3,
    choices: { fifo: "first", "sjf-cp": "first", "online-lpt": "longest" },
    fallbacks: { lookahead: "inconsistent" },
  });
  expect(decision.fallback).toBeUndefined();
});

it.each([
  { band: 30, winner: "before" },
  { band: 300, winner: "after" },
  { band: "inf", winner: "after" },
])(
  "uses the Run enqueue time and release origin at cold start (CAAS B=$band)",
  async ({ band, winner }) => {
    vi.stubEnv("ORBIT_CAAS_BAND_SEC", String(band));
    const f = withPolicy("caas-adapted");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const releasedAtMs = now - 40_000;
    for (const [id, age, rounds] of [
      ["initial", 20_000, 0],
      ["before", 10_001, 1],
      ["after", 10_000, 2],
    ] as const) {
      queue(f, id, 0, age, {
        workload: {
          chain: id,
          batch: "verify",
          progress: { rounds, sumMs: rounds * 1000, releasedAtMs },
        },
        tags: { phase: "verify" },
        resources: { cpus: 1, memGB: 1 },
      });
    }
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(winner);
    const event = f.store.events(winner).find((e) => e.kind === "scheduling");
    const decision = JSON.parse(event?.message ?? "{}");
    expect(decision).toMatchObject({
      policy: "caas-adapted",
      choices: { fifo: "initial", "caas-adapted": winner },
      caas: { bandSec: band, arrivalBand: 0, depthOpportunity: true },
      fallbacks: { "online-lpt": "missing-duration" },
    });
    expect(decision.fallback).toBeUndefined();
  },
);

it.each(["ordinary", "aged", "priority"])("does not overtake an %s head", async (mode) => {
  const f = withPolicy("feedback-first");
  queue(f, "first", 0, mode === "aged" ? 600000 : 5000, {
    ...hinted("first", 1),
    ...(mode === "ordinary" ? { workload: undefined } : {}),
    priority: mode === "priority" ? 1 : 0,
  });
  queue(f, "later", 0, 2000, hinted("later", 100000));
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("first");
});

it("preserves capacity protection even with a long predicted feedback gap", async () => {
  const f = withPolicy("lookahead");
  queue(f, "old", 0, 600000, { ...hinted("a", 5), resources: { cpus: 15, memGB: 1 } });
  queue(f, "next", 0, 2000, { ...hinted("b", 1000), resources: { cpus: 2, memGB: 1 } });
  await f.runs.tick();
  expect(f.launch).not.toHaveBeenCalled();
  expect(f.runs.get("next")?.queue?.blockedBy[0]?.runId).toBe("old");
});

it.each([false, true])("rotates chains after each grant (cold head: %s)", async (cold) => {
  const f = withPolicy("chain-rr", 3);
  const first = hinted("a", 100);
  queue(f, "a1", 0, 5000, cold ? { ...first, workload: { chain: "a", batch: "0" } } : first);
  queue(f, "a2", 0, 4000, hinted("a", 100));
  queue(f, "b", 0, 3000, hinted("b", 1));
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["a1", "b", "a2"]);
});

it("counts only independent verification in the feedback barrier", async () => {
  const f = withPolicy("lookahead");
  for (const [i, verification] of ["orbit:shared", "orbit:separate", "runner:separate"].entries()) {
    queue(f, String(i), 0, 5000 - i * 1000, {
      ...hinted(String(i), 100),
      tags: { phase: "solve", verification, batch_size: "3" },
    });
  }
  await f.runs.tick();
  const [id] = f.launch.mock.calls[0] ?? [];
  const event = f.store.events(String(id)).find((e) => e.kind === "scheduling");
  expect(JSON.parse(event?.message ?? "{}").projections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "0", barrierMs: 100 }),
      expect.objectContaining({ id: "1", barrierMs: 145 }),
      expect.objectContaining({ id: "2", barrierMs: 100 }),
    ]),
  );
});

function splitFixture(limit?: number, maxStarting = 8) {
  vi.stubEnv("ORBIT_STATIC_CHAINS", "a,b");
  const f = withPolicy("static-split", maxStarting);
  vi.mocked(f.internal.localBlocker).mockRestore();
  if (limit !== undefined) writeConfig(f.paths.config, { maxConcurrentDockerRuns: limit });
  return f;
}

it.each([undefined, 1])("prevents zero static Docker shares when C is %s", async (limit) => {
  const f = splitFixture(limit);
  await expect(
    f.runs.submit({
      image: "fixture",
      command: ["true"],
      workload: { chain: "a", batch: "initial" },
    }),
  ).rejects.toThrow(/max-docker-runs/);
  queue(f, "stored", 0, 1000, hinted("b", 1));
  await f.runs.tick();
  expect(f.runs.get("stored")).toMatchObject({
    state: "queued",
    lease: null,
    reason: expect.stringContaining("max-docker-runs"),
  });
});

it("requires an explicit static partition with distinct chain names", () => {
  const f = fixture();
  writeConfig(f.paths.config, { maxConcurrentDockerRuns: 4 });
  vi.stubEnv("ORBIT_SCHEDULING_POLICY", "static-split");
  try {
    for (const chains of [undefined, "a,a", "a,,b", "a,b/c"]) {
      vi.stubEnv("ORBIT_STATIC_CHAINS", chains);
      expect(() => new RunService({ store: f.store, paths: f.paths, probe: f.probe })).toThrow(
        /ORBIT_STATIC_CHAINS/,
      );
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects unknown static chains and requests that cannot fit a full share", async () => {
  const f = splitFixture(4);
  for (const [chain, cpus, memGB] of [
    ["missing", 1, 1],
    ["a", 9, 1],
    ["b", 1, 29],
  ] as const) {
    await expect(
      f.runs.submit({
        image: "fixture",
        command: ["true"],
        resources: { cpus, memGB },
        workload: { chain, batch: "initial" },
      }),
    ).rejects.toThrow(/static|chain/i);
  }
  expect(f.store.listRuns()).toHaveLength(0);
});

it("keeps the static share across batches, aging and failed cleanup without lending idle slots", async () => {
  const f = splitFixture(5);
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({
    nodes: () => [
      {
        name: "worker",
        online: true,
        leases: [],
        profiles: [],
        datasets: [],
        resources: f.resources,
      },
    ],
    dispatch,
    cancel: async () => {},
  });
  queue(f, "solve", 0, 610_000, hinted("a", 1));
  queue(f, "later", 0, 600_000, { ...hinted("a", 100), workload: { chain: "a", batch: "next" } });
  queue(f, "verify", 0, 1000, { ...hinted("a", 1), priority: 1, tags: { phase: "verify" } });
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["verify", "solve"]);
  expect(dispatch).not.toHaveBeenCalled();
  expect((await f.runs.resources()).admission?.staticSplit).toEqual({
    dockerPerChain: 2,
    cpusPerChain: 8,
    memGBPerChain: 28.8,
    chains: [
      { chain: "a", docker: 2, cpus: 2, memGB: 2 },
      { chain: "b", docker: 0, cpus: 0, memGB: 0 },
    ],
  });
  const waiting = f.runs.get("later");
  expect(waiting).toMatchObject({ state: "queued", lease: null });
  expect(waiting?.queue?.protectedOn).toBeUndefined();
  expect(waiting?.reason).toContain("Docker quota");
  if (!waiting) throw new Error("missing queued fixture");
  expect(await f.internal.startCheck(waiting.spec, true, [])).toMatchObject({
    ok: true,
    warn: true,
    detail: expect.stringContaining("Docker quota"),
  });
  const holder = f.runs.get("solve");
  if (!holder?.lease) throw new Error("missing fixture holder");
  vi.mocked(cleanupModule.retryCleanup).mockResolvedValue();
  f.store.putRun({ ...holder, state: "failed", cleanup: "failed" });
  queue(f, "other", 0, 1000, hinted("b", 1));
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["verify", "solve", "other"]);
  expect(f.runs.get("later")?.state).toBe("queued");
  f.store.putLease({ ...holder.lease, state: "released", releasedAt: new Date().toISOString() });
  f.store.putRun({ ...holder, state: "failed", cleanup: "done" });
  await f.runs.tick();
  expect(f.runs.get("later")?.state).toBe("starting");
});

it.each([
  { resource: "CPU", cpus: 5, memGB: 1, serviceCpu: 2 },
  { resource: "RAM", cpus: 1, memGB: 14, serviceCpu: 1 },
])(
  "charges all roles to the static $resource share and skips a blocked head",
  async ({ cpus, memGB, serviceCpu }) => {
    const f = splitFixture(8);
    queue(f, "holder", 0, 3000, { ...hinted("a", 1), resources: { cpus, memGB } });
    queue(f, "blocked", 0, 2000, {
      ...hinted("a", 1),
      resources: { cpus: 2, memGB },
      services: [
        { name: "service", role: "assistant", image: "fixture", cpus: serviceCpu, memGB: 1 },
      ],
    });
    queue(f, "other", 0, 1000, hinted("b", 1));
    await f.runs.tick();
    expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["holder", "other"]);
    expect(f.runs.get("blocked")?.state).toBe("queued");
  },
);

it("shares the global start limit and leaves ordinary untagged work under native admission", async () => {
  const f = splitFixture(2, 1);
  queue(f, "a", 0, 3000, hinted("a", 1));
  queue(f, "plain", 0, 2000, { resources: { cpus: 1, memGB: 1 } });
  queue(f, "b", 0, 1000, hinted("b", 1));
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("a");
  const holder = f.runs.get("a");
  if (!holder) throw new Error("missing fixture holder");
  f.store.putRun({ ...holder, state: "running" });
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["a", "plain"]);
  expect(f.runs.get("b")?.state).toBe("queued");
});

it("protects a mature request inside its own static share only", async () => {
  const f = splitFixture(8);
  queue(f, "holder", 0, 610000, { ...hinted("a", 1), resources: { cpus: 5, memGB: 1 } });
  queue(f, "needs-four", 0, 600000, { ...hinted("a", 1), resources: { cpus: 4, memGB: 1 } });
  queue(f, "peer", 0, 2000, hinted("b", 1));
  queue(f, "small", 0, 1000, hinted("a", 1));
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["holder", "peer"]);
  const event = f.store.events("peer").find((e) => e.kind === "scheduling");
  expect(JSON.parse(event?.message ?? "{}")).toMatchObject({ feasibleRuns: 1, feasibleChains: 1 });
  expect(f.runs.get("small")?.reason).toContain("protected for queued run needs-four");
  await f.runs.tick();
  expect(f.runs.get("small")?.state).toBe("queued");
});

it("passes a static share to the next mature request when the first is cancelled", async () => {
  const f = splitFixture(8);
  queue(f, "holder", 0, 700_000, { ...hinted("a", 1), resources: { cpus: 5, memGB: 1 } });
  await f.runs.tick();
  const large = { ...hinted("a", 1), resources: { cpus: 4, memGB: 1 } };
  queue(f, "first", 0, 620_000, large);
  queue(f, "second", 0, 600_000, large);
  queue(f, "peer", 0, 2000, hinted("b", 1));
  queue(f, "small", 0, 1000, hinted("a", 1));
  f.probe.mockImplementationOnce(async () => {
    await f.runs.cancel("first");
    return f.resources;
  });
  await f.runs.tick();
  expect(f.runs.get("first")?.state).toBe("cancelled");
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["holder", "peer"]);
  expect(f.runs.get("small")?.reason).toContain("protected for queued run second");
});

it("restricts a static scheduling decision to the available shares after outside load", async () => {
  const f = splitFixture(8);
  f.resources.cpu.busy = 5;
  f.resources.memory.availableGB = 40;
  queue(f, "holder", 0, 4000, { ...hinted("a", 1), resources: { cpus: 6, memGB: 20 } });
  queue(f, "peer", 0, 3000, hinted("b", 1));
  queue(f, "over", 0, 2000, hinted("a", 100));
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["holder", "peer"]);
  expect((await f.runs.resources()).admission?.staticSplit).toMatchObject({
    cpusPerChain: 6,
    memGBPerChain: 20,
  });
  const event = f.store.events("peer").find((e) => e.kind === "scheduling");
  expect(JSON.parse(event?.message ?? "{}")).toMatchObject({
    policy: "static-split",
    feasibleRuns: 1,
    feasibleChains: 1,
    choices: { "static-split": "peer", fifo: "peer" },
  });
});

it.each([
  ["fifo", "short"],
  ["chain-rr", "short"],
  ["sjf-cp", "short"],
  ["online-lpt", "long"],
  ["feedback-first", "long"],
  ["lookahead", "long"],
] as const)(
  "shares learned durations and successors in %s without changing submissions",
  async (policy, winner) => {
    const f = withPolicy(policy);
    const start = Date.now() - 60_000;
    const iso = (ms: number) => new Date(start + ms).toISOString();
    function online(chain: string, round: number, ms: number) {
      return {
        resources: { cpus: 1, memGB: 1 },
        tags: { phase: "solve" },
        workload: {
          chain,
          batch: String(round),
          progress: { releasedAtMs: start, rounds: round, sumMs: round * ms },
          online: {
            stage: "step",
            ...(round > 0 ? { previous: String(round - 1), continued: true, gapMs: ms } : {}),
          },
        },
      };
    }
    for (const [chain, ms] of [
      ["short", 20],
      ["long", 400],
    ] as const) {
      for (const i of [0, 1]) {
        const run = queue(f, chain + i, 0, 0, online(chain, i, ms));
        const t = 1000 + i * 1000;
        run.createdAt = iso(t - 10);
        run.cleanup = "done";
        run.state = "succeeded";
        run.lease = Lease.parse({
          id: run.id,
          runId: run.id,
          node: "fixture",
          gpuIds: [],
          cpus: 1,
          memGB: 1,
          state: "released",
          createdAt: iso(t),
          releasedAt: iso(t + ms),
        });
        f.store.putRun(run);
      }
      queue(f, chain, 0, chain === "short" ? 2000 : 1000, online(chain, 2, ms));
    }
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledExactlyOnceWith(winner);
    const event = f.store.events(winner).find((e) => e.kind === "scheduling");
    const decision = JSON.parse(event?.message ?? "{}");
    const ms = winner === "short" ? 20 : 400;
    expect(decision).toMatchObject({
      policy,
      forecast: {
        solveSamples: 2,
        solveMs: ms,
        opportunities: 2,
        workSamples: 1,
        next: { gapMs: ms, workMs: ms, probability: 1 },
      },
      choices: {
        fifo: "short",
        "online-lpt": "long",
        "sjf-cp": "short",
        "feedback-first": "long",
        lookahead: "long",
      },
    });
    expect(decision.fallback).toBeUndefined();
    expect(f.runs.get(winner)?.spec.workload?.solveMs).toBeUndefined();
  },
);

it.each(["feasible", "startup", "memory", "auth", "protection"])(
  "v2 counts only demand blocked by the Docker limit alone (%s)",
  async (gate) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(pressure, "readPressure").mockResolvedValue({ ioPct: 1 });
    vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "2");
    vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "1");
    const f = withPolicy("fifo", gate === "startup" ? 1 : 4);
    const tags = { bench: "job", phase: "solve" };
    queue(f, "busy", 0, 900_000, {
      ...hinted("current", 10),
      tags,
      resources: { cpus: 8, memGB: 1 },
    });
    if (gate === "protection")
      queue(f, "mature", 0, 800_000, { tags, resources: { cpus: 12, memGB: 1 } });
    queue(f, "next", 0, 1000, {
      ...hinted("other", 10),
      tags,
      resources: { cpus: 6, memGB: gate === "memory" ? 100 : 1 },
    });
    if (gate === "auth")
      vi.mocked(f.internal.localBlocker).mockImplementation(async (spec) =>
        spec.name === "next" ? "auth profile missing" : null,
      );
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledTimes(1);
    const holder = f.store.getRun("busy");
    if (!holder) throw new Error("missing busy run");
    if (gate !== "startup") {
      f.store.putRun({ ...holder, state: "running", startedAt: new Date(now).toISOString() });
      f.runs.observeEvaluation?.("busy", true);
    }
    clock.mockReturnValue(now + 60_000);
    await f.runs.tick();
    const feasible = gate === "feasible";
    expect((await f.runs.resources()).admission?.adaptive).toMatchObject({
      version: 2,
      limit: feasible ? 2 : 1,
      last: {
        blockedMs: feasible ? 60_000 : 0,
        backlogged: feasible,
        reason: feasible ? "probe-grow" : "unsaturated",
      },
    });
    expect(f.launch).toHaveBeenCalledTimes(feasible ? 2 : 1);
    if (!feasible) return;
    // Empty queue, but the trial slot is occupied. It should still retract on hard pressure.
    vi.mocked(pressure.readPressure).mockResolvedValue({ ioPct: 25 });
    clock.mockReturnValue(now + 120_000);
    await f.runs.tick();
    expect((await f.runs.resources()).admission).toMatchObject({
      activeDockerRuns: 2,
      adaptive: { limit: 1, cooldown: 2, last: { reason: "io", probeUsedMs: 60_000 } },
    });
    expect(f.store.getRun("next")?.lease?.state).toBe("active");
  },
);

it("covers distinct solve chains while the first lease is still active", async () => {
  const f = withPolicy("structure-first", 2);
  const release = Date.now() - 5000;
  for (const [id, chain, age] of [
    ["a1", "a", 3000],
    ["a2", "a", 2000],
    ["b1", "b", 1000],
  ] as const) {
    queue(f, id, 0, age, {
      resources: { cpus: 1, memGB: 1 },
      tags: { phase: "solve" },
      workload: {
        chain,
        batch: "h0",
        online: { stage: "step" },
        progress: { releasedAtMs: release, rounds: 0, sumMs: 0 },
        structure: {
          version: 1,
          planId: "full",
          stage: "train",
          measurement: 0,
          remainingMeasurements: 1,
          current: { solves: 2, separateVerifies: 0 },
          outgoing: { kind: "unknown" },
        },
      },
    });
  }
  await f.runs.tick();
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["a1", "b1"]);
  const ev = f.store.events("b1").find((e) => e.kind === "scheduling");
  expect(SchedulingDecision.parse(JSON.parse(ev?.message ?? "{}"))).toMatchObject({
    id: "b1",
    structure: { mode: "coverage", referenceId: "a2" },
  });
});

function deliveryJob(
  f: ReturnType<typeof fixture>,
  job: string,
  age: number,
  states: Parameters<Store["putTrial"]>[0]["state"][],
  chain = job,
) {
  const phase = states[0] === "verifying" ? "verify" : "solve";
  const run = queue(f, job, 0, age, {
    resources: { cpus: 1, memGB: 1 },
    priority: phase === "verify" ? 1 : 0,
    tags: { job, trial: `${job}.0`, phase, verification: "orbit:separate" },
    workload: {
      chain,
      batch: "h0",
      online: { stage: "step" },
      progress: { releasedAtMs: Date.now() - 120_000, rounds: 0, sumMs: 0 },
      structure: {
        version: 1,
        planId: "fixture",
        measurement: 0,
        stage: "train",
        current: { solves: states.length, separateVerifies: states.length },
        remainingMeasurements: 1,
        outgoing: { kind: "unknown" },
      },
    },
  });
  states.forEach((state, i) => {
    const id = `${job}.${i}`;
    f.store.putTrial({
      id,
      jobId: job,
      method: "fixture",
      task: String(i),
      seed: 1,
      state,
      solveRunId: state === "pending" ? null : state === "solving" ? run.id : `${id}.solve`,
      verifyRunId: state === "verifying" ? run.id : state === "done" ? `${id}.verify` : null,
      issues: [],
      history: [],
      createdAt: run.createdAt,
      endedAt: state === "done" ? new Date().toISOString() : null,
      outcome:
        state === "done"
          ? {
              execution: "succeeded",
              evaluation: "valid",
              score: 1,
              maxScore: 1,
              issues: [],
              cleanup: "done",
              review: null,
            }
          : null,
    });
  });
}

it("counts outstanding delivery trials by Job, including unmaterialized solves and a rescore once", () => {
  const f = withPolicy("delivery-first");
  deliveryJob(f, "job", 1000, ["solving", "pending", "done", "done"]);
  deliveryJob(f, "other", 500, ["solving"]);
  const counts = () => f.store.outstandingTrials(["job", "job", "missing"]);
  expect([...counts().keys()]).toEqual(["job"]);
  expect(counts().get("job")).toMatchObject({ total: 4, solves: 2, verifying: 0 });
  const old = f.store.getTrial("job.2");
  if (!old?.outcome) throw new Error("missing completed trial");
  const { verifyRunId, outcome, endedAt } = old;
  f.store.putTrial({
    ...old,
    state: "verifying",
    verifyRunId: "rescore",
    outcome: null,
    endedAt: null,
    history: [{ verifyRunId, outcome, endedAt }],
  });
  expect(counts().get("job")).toMatchObject({ total: 4, solves: 2, verifying: 1 });
});

it("delivery-first separates sibling Jobs and ranks their outstanding fractions before timing samples", async () => {
  const f = withPolicy("delivery-first");
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  deliveryJob(f, "small", 3000, ["solving", "done"]);
  deliveryJob(
    f,
    "early",
    2000,
    ["solving", "pending", "pending", "done", "done", "done"],
    "siblings",
  );
  deliveryJob(f, "late", 1000, ["solving", "pending", "done", "done", "done", "done"], "siblings");
  await f.runs.tick();
  expect(f.launch).toHaveBeenCalledExactlyOnceWith("late");
  expect(f.store.getRun("late")?.lease?.state).toBe("active");
  const event = f.store.events("late").find((e) => e.kind === "scheduling");
  expect(SchedulingDecision.parse(JSON.parse(event?.message ?? "{}"))).toMatchObject({
    policy: "delivery-first",
    choices: { fifo: "small", "delivery-first": "late" },
    structure: {
      mode: "delivery-fraction",
      comparableBatches: 3,
      delivery: { solves: 2, separateVerifies: 2 },
    },
  });
});

it("delivery-first protects the oldest due first solve without overtaking independent verification", async () => {
  const f = withPolicy("delivery-first", 2);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  deliveryJob(f, "due", 10_000, ["solving", "pending", "pending"]);
  deliveryJob(f, "nearly", 9_999, ["solving", "done", "done"]);
  deliveryJob(f, "grader", 1000, ["verifying"]);
  vi.stubEnv("ORBIT_QUEUE_GRACE_SEC", "40");
  try {
    await f.runs.tick();
  } finally {
    vi.unstubAllEnvs();
  }
  expect(f.launch.mock.calls.map(([id]) => id)).toEqual(["grader", "due"]);
  const event = f.store.events("due").find((e) => e.kind === "scheduling");
  expect(SchedulingDecision.parse(JSON.parse(event?.message ?? "{}"))).toMatchObject({
    structure: { mode: "first-due" },
    forecast: { structure: { firstSolveLeased: false } },
  });
});

it("v4 keeps a full inference budget unavailable to arbitrary verify tags but leases local scoring", async () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "4");
  vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "3");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_INITIAL", "1");
  const f = withPolicy("delivery-first", 4);
  const tags = { bench: "job", phase: "verify" };
  queue(f, "solve", 0, 5000, { ...hinted("a", 10), tags: { ...tags, phase: "solve" } });
  await f.runs.tick();
  queue(f, "ordinary", 0, 3000, { ...hinted("b", 10), tags });
  const run = queue(f, "local", 0, 2000, { ...hinted("a", 10), tags });
  f.store.putRun({ ...run, inferenceFree: true });
  await f.runs.tick();
  expect(f.store.getRun("local")?.lease?.state).toBe("active");
  expect(f.store.getRun("ordinary")?.reason).toContain("inference concurrency");
  expect((await f.runs.resources()).admission).toMatchObject({
    activeDockerRuns: 2,
    activeInferenceRuns: 1,
    adaptive: { limit: 3, inference: { limit: 1 } },
  });
  const solve = f.store.getRun("solve");
  if (!solve) throw new Error("missing solve");
  f.store.putRun({ ...solve, state: "succeeded", cleanup: "pending" });
  await f.runs.tick();
  expect(f.store.getRun("ordinary")?.state).toBe("queued");
  expect((await f.runs.resources()).admission?.activeInferenceRuns).toBe(1);
});

it.each(["joint", "inference", "memory"])(
  "v4 tests only additional feasible capacity and watches an empty-queue probe (%s)",
  async (mode) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(pressure, "readPressure").mockResolvedValue({ ioPct: 1, waiting: 0, latencyMs: 50 });
    vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "4");
    vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", mode === "inference" ? "3" : "1");
    vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_INITIAL", "1");
    vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_FILE", "/test");
    const f = withPolicy("fifo", 4);
    const tags = { bench: "job", phase: "solve" };
    queue(f, "busy", 0, 5000, { ...hinted("a", 10), tags });
    queue(f, "next", 0, 3000, {
      ...hinted("b", 10),
      tags,
      resources: { cpus: 1, memGB: mode === "memory" ? 100 : 1 },
    });
    await f.runs.tick();
    expect(f.launch).toHaveBeenCalledTimes(1);
    for (const i of [1, 2]) {
      clock.mockReturnValue(now + i * 60000);
      await f.runs.tick();
    }
    const joint = mode === "joint";
    expect((await f.runs.resources()).admission?.adaptive).toMatchObject({
      limit: joint ? 2 : mode === "inference" ? 3 : 1,
      inference: { limit: mode === "memory" ? 1 : 2 },
      last: {
        jointBlockedMs: joint ? 60000 : 0,
        inference: { blockedMs: mode === "inference" ? 60000 : 0 },
      },
    });
    if (mode === "memory") return;
    expect(f.launch).toHaveBeenCalledTimes(2);
    vi.mocked(pressure.readPressure).mockResolvedValue({ ioPct: 1, waiting: 2 });
    clock.mockReturnValue(now + 180000);
    await f.runs.tick();
    expect((await f.runs.resources()).admission).toMatchObject({
      activeInferenceRuns: 2,
      adaptive: { limit: joint ? 1 : 3, inference: { limit: 1, cooldown: 2 } },
    });
  },
);

it.each(["local", "memory"])(
  "v5 checks real queue demand before a floor probe (%s)",
  async (mode) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(pressure, "readPressure").mockResolvedValue({ ioPct: 17, waiting: 0 });
    vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "5");
    vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "1");
    vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_INITIAL", "4");
    vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_FILE", "/test");
    const f = withPolicy("fifo", 4);
    const tags = { bench: "job", phase: "solve" };
    queue(f, "busy", 0, 5000, { ...hinted("a", 10), tags });
    queue(f, "next", 0, 3000, {
      ...hinted("b", 10),
      tags,
      resources: { cpus: 1, memGB: mode === "memory" ? 100 : 1 },
    });
    await f.runs.tick();
    for (const tick of [1, 2]) {
      clock.mockReturnValue(now + tick * 60_000);
      await f.runs.tick();
    }
    const eligible = mode === "local";
    expect(f.launch).toHaveBeenCalledTimes(eligible ? 2 : 1);
    expect((await f.runs.resources()).admission?.adaptive).toMatchObject({
      version: 5,
      limit: eligible ? 2 : 1,
      inference: { limit: 4 },
      last: { reason: eligible ? "probe-floor" : "unsaturated", floorWindows: eligible ? 2 : 0 },
    });
    if (!eligible) return;
    vi.mocked(pressure.readPressure).mockResolvedValue({ waiting: 1, localWaiting: 0, ioPct: 10 });
    clock.mockReturnValue(now + 180000);
    await f.runs.tick();
    expect((await f.runs.resources()).admission).toMatchObject({
      activeDockerRuns: 2,
      activeInferenceRuns: 2,
      adaptive: {
        limit: 1,
        inference: { limit: 4 },
        last: { reason: "rollback-floor-gateway", inference: { queueScope: "external" } },
      },
    });
    expect(f.store.getRun("next")?.lease?.state).toBe("active");
  },
);
