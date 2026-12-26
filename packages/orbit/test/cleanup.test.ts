// Run cleanup ordering against a real store; container removal is an explicit double.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, Run, RunUsage } from "../src/contracts/index.ts";
import type * as services from "../src/executor/container/services.ts";
import * as docker from "../src/executor/docker.ts";
import * as processBackend from "../src/executor/process/backend.ts";
import * as records from "../src/records/index.ts";
import {
  changingRunFiles,
  cleanup,
  finalize,
  measureMissing,
  retryCleanup,
} from "../src/runs/cleanup.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  inspectContainer: vi.fn(async () => null),
  removeContainer: vi.fn(async () => true),
}));
// The backends' own cleanup is checked in their tests; here it only decides whether to release.
vi.mock("../src/executor/process/backend.ts", async (original) => ({
  ...(await original<typeof processBackend>()),
  cleanupProcess: vi.fn(async () => true),
  redactLog: vi.fn(async () => {}),
}));
vi.mock("../src/executor/container/services.ts", async (original) => ({
  ...(await original<typeof services>()),
  cleanupServices: vi.fn(async () => true),
}));

const homes: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  vi.clearAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const at = "2026-11-11T00:00:00.000Z";

function fixture(backend: "docker" | "process" = "docker") {
  const home = mkdtempSync(join(tmpdir(), "orbit-cleanup-"));
  homes.push(home);
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const lease = Lease.parse({
    id: "lease",
    runId: "r",
    node: "n",
    gpuIds: ["GPU-0"],
    cpus: 1,
    memGB: 1,
    state: "active",
    createdAt: at,
    releasedAt: null,
  });
  const run = Run.parse({
    id: "r",
    spec: { command: ["true"], backend, ...(backend === "docker" ? { image: "fixture" } : {}) },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "n",
    image: null,
    containerId: "c",
    lease,
    code: null,
    cleanup: "pending",
    note: "",
    createdAt: at,
    startedAt: at,
    endedAt: at,
  });
  store.tx(() => {
    store.putRun(run);
    store.putLease(lease);
  });
  const events: string[] = [];
  const ctx = {
    store,
    paths,
    homeLabel: "fixture-home",
    active: new Map(),
    mustGet: (id: string) => store.getRun(id) as Run,
    save: (r: Run, _kind?: string, text?: string) => {
      store.putRun(r);
      if (text) events.push(text);
    },
    // A missing run directory: measuring finds nothing to record.
    dirs: () => ({ root: join(home, "absent") }),
    trajectory: vi.fn(async () => null),
  } as unknown as Parameters<typeof cleanup>[0];
  return { store, run, ctx, events };
}

it("discards an old startup scan even when a later write and its measurement finish first", async () => {
  const { ctx, run, store } = fixture();
  const root = join(ctx.paths.runs, run.id);
  mkdirSync(root, { recursive: true });
  store.putRun({ ...run, cleanup: "done", sizeBytes: null });
  const earlier = Promise.withResolvers<number>();
  const spy = vi.spyOn(records, "dirBytes").mockReturnValueOnce(earlier.promise);
  const startup = measureMissing(ctx);
  try {
    await expect.poll(() => spy.mock.calls.length).toBe(1);
    {
      using _pending = changingRunFiles(ctx, run.id);
      writeFileSync(join(root, "data"), "measured");
      await measureMissing(ctx);
      expect(spy).toHaveBeenCalledTimes(1);
    }
    await expect.poll(() => store.getRun(run.id)?.sizeBytes).toBe(8);
    expect(spy).toHaveBeenCalledTimes(2);
  } finally {
    earlier.resolve(1);
    await startup;
    spy.mockRestore();
  }
  expect(store.getRun(run.id)?.sizeBytes).toBe(8);
});

it("persists an unknown size until a post-cleanup write is measured, even across restart", async () => {
  const { ctx, run, store } = fixture();
  const root = join(ctx.paths.runs, run.id);
  mkdirSync(root, { recursive: true });
  store.putRun({ ...run, cleanup: "done", sizeBytes: 21 });
  {
    using _pending = changingRunFiles(ctx, run.id);
    writeFileSync(join(root, "new"), "new");
    Object.assign(ctx, { stopped: true });
  }
  expect(store.getRun(run.id)?.sizeBytes).toBeNull();
  const restarted = new Store(ctx.paths.db);
  stores.push(restarted);
  await measureMissing({
    ...ctx,
    store: restarted,
    stopped: false,
    save: (r) => restarted.putRun(r),
  });
  expect(restarted.getRun(run.id)?.sizeBytes).toBe(3);
});

it("retries incomplete measurements independently of cleanup, leases and neighbouring Runs", async () => {
  const { ctx, run, store } = fixture();
  const root = join(ctx.paths.runs, run.id);
  mkdirSync(join(root, "private-output"), { recursive: true });
  writeFileSync(join(root, "log"), "test");
  writeFileSync(join(root, "private-output", "score"), "123456789");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const original = fs.open;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (String(path).endsWith("/private-output"))
      throw Object.assign(new Error("fixture denial"), { code: "EACCES" });
    return original(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    await cleanup(ctx, run);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(store.getRun(run.id)).toMatchObject({
      cleanup: "done",
      lease: { state: "released" },
      sizeBytes: null,
    });
    const other = {
      ...run,
      id: "other",
      createdAt: "2026-01-01T00:00:00Z",
      cleanup: "done" as const,
      lease: null,
    };
    store.putRun(other);
    mkdirSync(join(ctx.paths.runs, other.id));
    writeFileSync(join(ctx.paths.runs, other.id, "log"), "healthy");
    await measureMissing(ctx);
    expect(store.getRun(run.id)?.sizeBytes).toBeNull();
    expect(store.getRun(other.id)?.sizeBytes).toBe(7);
  } finally {
    spy.mockRestore();
    error.mockRestore();
    syncBuiltinESMExports();
  }
  await measureMissing(ctx);
  expect(store.getRun(run.id)?.sizeBytes).toBe(13);
});

it("does not warn about missing data when a Run is deleted during a background scan", async () => {
  const { ctx, run, store } = fixture();
  const root = join(ctx.paths.runs, run.id);
  mkdirSync(root, { recursive: true });
  store.putRun({ ...run, cleanup: "done", lease: null });
  const warn = vi.spyOn(console, "error").mockImplementation(() => {});
  const open = fs.open;
  const spy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
    if (path === root) {
      store.deleteRuns([run.id]);
      rmSync(root, { recursive: true });
    }
    return open(path, flags, mode);
  });
  syncBuiltinESMExports();
  try {
    await measureMissing(ctx);
    expect(store.getRun(run.id)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
    warn.mockRestore();
    syncBuiltinESMExports();
  }
});

it.each(["docker", "process"] as const)(
  "finishes an unleased %s cancellation without contacting the executor",
  async (backend) => {
    const { ctx, store, run } = fixture(backend);
    store.putRun({ ...run, state: "running", exitCode: null, endedAt: null });
    const queued: Run = {
      ...run,
      id: "waiting",
      state: "queued",
      startedAt: null,
      endedAt: null,
      exitCode: null,
      containerId: null,
      lease: null,
    };
    store.putRun(queued);
    const result = await finalize(
      { ...ctx, disarmTimeout: vi.fn(), tick: vi.fn(async () => {}) },
      queued,
      "cancelled",
      null,
      null,
    );
    expect(result).toMatchObject({ state: "cancelled", cleanup: "done", lease: null });
    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(processBackend.cleanupProcess).not.toHaveBeenCalled();
    expect(store.activeLeases()).toEqual([run.lease]);
    // The same proof applies to an incomplete cancellation recovered after a crash.
    store.putRun({ ...result, cleanup: "pending" });
    await retryCleanup(ctx);
    expect(store.getRun(queued.id)?.cleanup).toBe("done");
    expect(docker.removeContainer).not.toHaveBeenCalled();
    expect(processBackend.cleanupProcess).not.toHaveBeenCalled();
  },
);

it.each(["lease", "container", "start", "unknown"] as const)(
  "still checks Docker on a cancellation with %s evidence",
  async (evidence) => {
    const { ctx, store, run } = fixture();
    const cancelled: Run = {
      ...run,
      id: evidence === "lease" ? run.id : "other",
      state: "cancelled",
      reason: evidence === "unknown" ? null : "cancelled while queued",
      startedAt: evidence === "start" ? at : null,
      exitCode: null,
      containerId: evidence === "container" ? "observed" : null,
      lease: null,
    };
    store.putRun(cancelled);
    if (!cancelled.containerId)
      vi.mocked(docker.inspectContainer).mockResolvedValueOnce({
        id: "observed",
        owner: { home: ctx.homeLabel, run: cancelled.id },
        createdAt: cancelled.createdAt,
        running: false,
        exitCode: 1,
        oomKilled: false,
        gpuIds: [],
        pid: 0,
        health: null,
      });
    vi.mocked(docker.removeContainer).mockResolvedValueOnce(false);
    await cleanup(ctx, cancelled);
    expect(docker.removeContainer).toHaveBeenCalledTimes(1);
    expect(store.getRun(cancelled.id)?.cleanup).toBe("failed");
    expect(store.activeLeases()).toEqual([run.lease]);
  },
);

it("keeps the lease while container removal fails and releases it once removal succeeds", async () => {
  const f = fixture();
  vi.mocked(docker.removeContainer).mockResolvedValueOnce(false);
  await cleanup(f.ctx, f.run);
  expect(f.store.getRun("r")).toMatchObject({ cleanup: "failed", lease: { state: "active" } });
  expect(f.store.activeLeases().map((l) => l.id)).toEqual(["lease"]);
  expect(f.ctx.trajectory).not.toHaveBeenCalled();
  expect(f.events).toEqual(["container removal failed; lease kept until it succeeds"]);

  // A retry that fails again records nothing new.
  vi.mocked(docker.removeContainer).mockResolvedValueOnce(false);
  await cleanup(f.ctx, f.store.getRun("r") as Run);
  expect(f.events).toHaveLength(1);

  await cleanup(f.ctx, f.store.getRun("r") as Run);
  expect(docker.removeContainer).toHaveBeenLastCalledWith("c");
  const done = f.store.getRun("r");
  expect(done).toMatchObject({ cleanup: "done", lease: { state: "released" } });
  expect(done?.lease?.releasedAt).toEqual(expect.any(String));
  expect(f.store.activeLeases()).toEqual([]);
  expect(f.events.at(-1)).toBe("container removed, lease released");
});

it("keeps a process run's lease until its process and child containers are gone", async () => {
  const f = fixture("process");
  vi.mocked(processBackend.cleanupProcess).mockResolvedValueOnce(false);
  await cleanup(f.ctx, f.run);
  expect(docker.removeContainer).not.toHaveBeenCalled();
  expect(f.store.getRun("r")?.cleanup).toBe("failed");
  expect(f.store.activeLeases()).toHaveLength(1);
  await cleanup(f.ctx, f.store.getRun("r") as Run);
  expect(f.store.getRun("r")?.cleanup).toBe("done");
  expect(f.store.activeLeases()).toEqual([]);
});

it("still removes the container but keeps the lease if temporary environment cleanup fails", async () => {
  const { ctx, store, run, events } = fixture();
  const clear = vi.spyOn(docker, "clearContainerEnv").mockReturnValueOnce(false);
  try {
    await cleanup(ctx, run);
    expect(docker.removeContainer).toHaveBeenCalledExactlyOnceWith("c");
    expect(store.getRun("r")).toMatchObject({ cleanup: "failed", lease: { state: "active" } });
    expect(events[0]).toContain("temporary environment cleanup failed");
    await retryCleanup(ctx);
    expect(store.getRun("r")).toMatchObject({ cleanup: "done", lease: { state: "released" } });
  } finally {
    clear.mockRestore();
  }
});

it("shares a single in-flight process cleanup and permits a fresh retry after rejection", async () => {
  const { ctx, store, run } = fixture("process");
  const gate = Promise.withResolvers<boolean>();
  const backend = vi.mocked(processBackend.cleanupProcess).mockReturnValueOnce(gate.promise);
  const attempts = Promise.allSettled([cleanup(ctx, run), cleanup(ctx, { ...run })]);
  gate.reject(new Error("synthetic cleanup error"));
  expect((await attempts).map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(backend).toHaveBeenCalledOnce();
  expect(store.activeLeases()).toHaveLength(1);
  await retryCleanup(ctx);
  expect(backend).toHaveBeenCalledTimes(2);
  expect(store.getRun(run.id)?.cleanup).toBe("done");
  expect(store.activeLeases()).toEqual([]);
});

it("bounds native recovery work, retries failures individually and leaves live Runs alone", async () => {
  const { ctx, store, run } = fixture("process");
  for (let i = 0; i < 8; i++) {
    const id = `retry-${i}`;
    const lease = Lease.parse({ ...run.lease, runId: id, id: `lease-${i}` });
    store.putLease(lease);
    store.putRun({ ...run, id, lease });
  }
  ctx.active.set("r", {});
  let busy = 0;
  let peak = 0;
  const backend = vi.mocked(processBackend.cleanupProcess);
  const attempt = (ok: boolean) => async () => {
    busy++;
    peak = Math.max(peak, busy);
    await Promise.resolve();
    busy--;
    return ok;
  };
  backend.mockImplementation(attempt(false));
  try {
    await retryCleanup(ctx);
    expect(peak).toBe(4);
    expect(store.activeLeases()).toHaveLength(9);
    expect(store.getRun("r")?.cleanup).toBe("pending");
    expect(backend).toHaveBeenCalledTimes(8);
    peak = 0;
    backend
      .mockRejectedValueOnce(new Error("one inaccessible Run"))
      .mockImplementation(attempt(true));
    await expect(retryCleanup(ctx)).rejects.toThrow("one inaccessible Run");
    expect(peak).toBe(1);
    expect(backend).toHaveBeenCalledTimes(16);
    expect(store.activeLeases()).toHaveLength(2);
    await retryCleanup(ctx);
    expect(backend).toHaveBeenCalledTimes(17);
    expect(store.activeLeases().map((l) => l.id)).toEqual(["lease"]);
  } finally {
    backend.mockReset();
  }
});

it("never releases a lease from a late cleanup result during shutdown", async () => {
  const { ctx, store, run } = fixture("process");
  const gate = Promise.withResolvers<boolean>();
  vi.mocked(processBackend.cleanupProcess).mockReturnValueOnce(gate.promise);
  const finishing = cleanup(ctx, run);
  Object.assign(ctx, { stopped: true });
  gate.resolve(true);
  await finishing;
  expect(store.activeLeases()).toHaveLength(1);
  expect(store.getRun("r")?.cleanup).toBe("pending");
});

it("persists the generated summary before cleanup and keeps execution and cleanup independent of conversion failures", async () => {
  const f = fixture();
  const summary = {
    schema: "ATIF-v1.7" as const,
    steps: 1,
    completeness: "complete" as const,
    importer: { name: "codex-rollout", version: 1 },
  };
  const tokens = {
    input: 10,
    cachedInput: 2,
    cacheWrite: null,
    output: 3,
    reasoning: null,
    calls: 1,
    source: "session" as const,
  };
  vi.mocked(f.ctx.trajectory).mockImplementationOnce(async (id, finalized) => {
    expect(finalized).toBe(true);
    expect(docker.removeContainer).toHaveBeenCalled();
    expect(f.store.activeLeases()).toHaveLength(1);
    f.store.putRun({ ...f.ctx.mustGet(id), trajectory: summary, tokens });
    return null;
  });
  await cleanup(f.ctx, f.run);
  expect(f.store.getRun("r")).toMatchObject({
    state: "succeeded",
    cleanup: "done",
    trajectory: summary,
    tokens,
  });
  const failed = fixture();
  vi.mocked(failed.ctx.trajectory).mockRejectedValueOnce(new Error("invalid session"));
  await cleanup(failed.ctx, failed.run);
  expect(failed.store.getRun("r")).toMatchObject({
    state: "succeeded",
    cleanup: "done",
    trajectory: null,
  });
  expect(failed.store.activeLeases()).toEqual([]);
});

it("keeps annotations saved while cleanup waits for trajectory generation", async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<null>();
  vi.mocked(f.ctx.trajectory).mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  const cleaning = cleanup(f.ctx, f.run);
  await entered.promise;
  f.store.putRun({ ...f.ctx.mustGet("r"), note: "Keep this finding", folder: "reviewed" });
  expect(f.store.activeLeases()).toHaveLength(1);
  gate.resolve(null);
  await cleaning;
  expect(f.store.getRun("r")).toMatchObject({
    state: "succeeded",
    cleanup: "done",
    note: "Keep this finding",
    folder: "reviewed",
    lease: { state: "released" },
  });
  expect(f.store.activeLeases()).toEqual([]);
});

it.each(["docker", "process"] as const)(
  "preserves newer Run metadata when finalizing a %s run from an earlier execution snapshot",
  async (backend) => {
    const f = fixture(backend);
    const running = { ...f.run, state: "running" as const, exitCode: null, endedAt: null };
    f.store.putRun(running);
    f.store.putRun({ ...running, note: "Edited while usage was sampled", folder: "first" });
    const ctx = {
      ...f.ctx,
      disarmTimeout: vi.fn(),
      redactor: () => ({ apply: (text: string) => text }),
      tick: vi.fn(async () => {}),
    } as unknown as Parameters<typeof finalize>[0];
    // Only process runs redact their log file after the fact.
    if (backend === "process")
      vi.mocked(processBackend.redactLog).mockImplementationOnce(async () => {
        f.store.putRun({
          ...f.ctx.mustGet("r"),
          note: "Edited while logs were collected",
          folder: "second",
        });
      });
    running.usage = RunUsage.parse({
      samples: 2,
      peakMemGB: 0.4,
      peakCpus: 0.8,
      meanCpus: 0.3,
      peakGpuMemGB: null,
    });
    const done = await finalize(ctx, running, "succeeded", 0, null);
    expect(done.usage).toEqual(running.usage);
    expect(done).toMatchObject({
      state: "succeeded",
      exitCode: 0,
      cleanup: "done",
      lease: { state: "released" },
      note:
        backend === "process"
          ? "Edited while logs were collected"
          : "Edited while usage was sampled",
      folder: backend === "process" ? "second" : "first",
    });
    expect(f.store.activeLeases()).toEqual([]);
  },
);

it.each([false, true])(
  "keeps confirmed cleanup when an overlapping removal returns %s later",
  async (removed) => {
    const f = fixture();
    const gate = Promise.withResolvers<boolean>();
    vi.mocked(docker.removeContainer).mockReturnValueOnce(gate.promise);
    const delayed = cleanup(f.ctx, f.run);
    await cleanup(f.ctx, f.run);
    const confirmed = f.store.getRun("r");
    expect(confirmed?.cleanup).toBe("done");
    expect(f.store.activeLeases()).toEqual([]);
    gate.resolve(removed);
    await delayed;
    expect(f.store.getRun("r")).toEqual(confirmed);
    expect(f.events).toEqual(["container removed, lease released"]);
  },
);
