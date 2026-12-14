// Run cleanup ordering against a real store; container removal is an explicit double.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, Run, RunUsage } from "../src/contracts/index.ts";
import type * as services from "../src/executor/container/services.ts";
import * as docker from "../src/executor/docker.ts";
import * as processBackend from "../src/executor/process/backend.ts";
import { cleanup, finalize } from "../src/runs/cleanup.ts";
import { Store } from "../src/store/index.ts";

vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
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
      finishAuth: vi.fn(),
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
