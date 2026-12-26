// Real Run service, scheduler, SQLite and snapshot queue. Launch, Docker and host probes are doubles.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Run } from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import * as registry from "../src/lib/private-json.ts";
import { finalize, retryCleanup } from "../src/runs/cleanup.ts";
import type { RunContext } from "../src/runs/context.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const empty = (ids: string[]) => new Map(ids.map((id) => [id, [] as string[]]));
vi.mock("../src/executor/docker.ts", async (original) => ({
  ...(await original<typeof docker>()),
  containersWithLabel: vi.fn(async () => []),
  networksWithLabel: vi.fn(async () => []),
  volumesWithLabel: vi.fn(async () => []),
  removeVolume: vi.fn(async () => true),
  snapshotImages: vi.fn(async (ids: string[]) => empty(ids)),
  labelledResources: vi.fn(async () => []),
}));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-process-retry-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "fixture" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const auth = new AuthStore(paths.auth);
  const agents = new AgentRegistry(paths.agents);
  const runs = new RunService({
    paths,
    store,
    auth,
    agents,
    shim: ["unused"],
    probe: async () => ({
      node: "fixture",
      devices: [],
      gpus: [],
      gpuError: null,
      probedAt: new Date().toISOString(),
      cpu: { count: 8, load1: 0, busy: 0 },
      memory: { totalGB: 64, availableGB: 60 },
      disk: { path: paths.data, totalGB: 100, freeGB: 50 },
    }),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    await runs.stop();
    store.close();
    stopped = true;
  };
  cleanup.push(async () => {
    await stop();
    rmSync(home, { recursive: true, force: true });
  });
  const submit = () => runs.submit({ backend: "process", manual: true, command: ["true"] });
  const context = (runs as unknown as { context: RunContext }).context;
  return { runs, store, submit, stop, paths, auth, agents, context };
}

function failedFixture() {
  const f = fixture();
  const { paths, auth, store, runs } = f;
  const marker = "synthetic-log-value";
  auth.put({ name: "fixture", harness: "codex", kind: "api-key", secret: marker });
  const saved = readFileSync(paths.auth);
  const seed = (id: string) => {
    const at = new Date().toISOString();
    const run = Run.parse({
      id,
      spec: { backend: "process", command: ["true"], auth: "fixture" },
      state: "succeeded",
      reason: null,
      exitCode: 0,
      node: paths.node,
      image: null,
      containerId: null,
      lease: {
        id: `lease-${id}`,
        runId: id,
        node: paths.node,
        gpuIds: [],
        cpus: 1,
        memGB: 1,
        state: "active",
        createdAt: at,
        releasedAt: null,
      },
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: at,
      startedAt: at,
      endedAt: at,
    });
    store.putRun(run);
    if (run.lease) store.putLease(run.lease);
    const dirs = runs.dirs(id);
    mkdirSync(dirs.agent, { recursive: true });
    writeFileSync(dirs.log, marker);
    return dirs.log;
  };
  return { ...f, seed, saved };
}

it.each([
  { failure: "auth", scans: 4, profileReads: 8, agentReads: 0, writes: 0 },
  { failure: "agents", scans: 4, profileReads: 8, agentReads: 4, writes: 4 },
  { failure: "snapshot", scans: 7, profileReads: 2, agentReads: 1, writes: 1 },
] as const)(
  "limits repeated work on a persistent $failure failure",
  async ({ failure, scans, profileReads, agentReads, writes }) => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const { context, paths, saved, seed, auth, agents, store } = failedFixture();
    const log = seed("blocked");
    const profiles = vi.spyOn(auth, "get");
    const definitions = vi.spyOn(agents, "get");
    const images = vi.mocked(docker.snapshotImages);
    if (failure === "snapshot") images.mockResolvedValue(null);
    else writeFileSync(paths[failure], "{");
    let rewrites = 0;
    for (let round = 0; round < 20; round++) {
      if (round) vi.advanceTimersByTime(3000);
      const before = statSync(log);
      await retryCleanup(context);
      if (statSync(log).ino !== before.ino) rewrites++;
    }
    expect(store.activeLeases()).toHaveLength(1);
    expect(images).toHaveBeenCalledTimes(scans);
    expect(docker.containersWithLabel).toHaveBeenCalledTimes(scans);
    expect(docker.networksWithLabel).toHaveBeenCalledTimes(scans);
    expect(docker.volumesWithLabel).toHaveBeenCalledTimes(scans);
    expect(profiles).toHaveBeenCalledTimes(profileReads);
    expect(definitions).toHaveBeenCalledTimes(agentReads);
    expect(rewrites).toBe(writes);
    expect(store.eventsPage("blocked", { kind: "cleanup", limit: 50 })).toHaveLength(1);
    // The last registry check ran at 45s. A repaired file must wake the retry at 57s.
    if (failure === "snapshot") {
      images.mockImplementation(async (ids) => empty(ids));
      vi.advanceTimersByTime(15_000);
    } else if (failure === "auth") writeFileSync(paths.auth, saved);
    else writeFileSync(paths.agents, '{"version":1,"agents":[]}');
    await retryCleanup(context);
    expect(images).toHaveBeenCalledTimes(scans + 1);
    expect(store.activeLeases()).toEqual([]);
    expect(readFileSync(log, "utf8")).not.toContain("synthetic-log-value");
  },
);

it("checks a shared damaged registry once per pass and rechecks resources after repair", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const { context, paths, saved, seed, store } = failedFixture();
  seed("one");
  seed("two");
  writeFileSync(paths.auth, "{");
  await retryCleanup(context);
  const version = vi.spyOn(registry, "registryVersion");
  const images = vi.mocked(docker.snapshotImages).mockClear();
  await retryCleanup(context);
  expect(version).toHaveBeenCalledExactlyOnceWith(paths.auth);
  expect(images).not.toHaveBeenCalled();
  writeFileSync(paths.auth, saved);
  images.mockResolvedValueOnce(null);
  await retryCleanup(context);
  expect(images).toHaveBeenCalledTimes(2);
  expect(store.activeLeases()).toHaveLength(1);
  await retryCleanup(context);
  expect(images).toHaveBeenCalledTimes(3);
  expect(store.activeLeases()).toEqual([]);
});

it("keeps other Runs moving while a blocked Run waits and wakes it on explicit reconciliation", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const { context, seed, store, runs } = failedFixture();
  seed("blocked");
  const images = vi
    .mocked(docker.snapshotImages)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null);
  await retryCleanup(context);
  await retryCleanup(context);
  seed("other");
  await retryCleanup(context);
  expect(images.mock.calls.map(([ids]) => ids)).toEqual([["blocked"], ["blocked"], ["other"]]);
  expect(store.activeLeases().map((lease) => lease.runId)).toEqual(["blocked"]);
  await runs.reconcile();
  await vi.waitFor(() => expect(store.activeLeases()).toEqual([]));
  expect(images).toHaveBeenCalledTimes(4);
  expect(images.mock.calls.at(-1)?.[0]).toEqual(["blocked"]);
});

it("cancels manual Runs without inspecting resources that never launched", async () => {
  const { runs, store, submit } = fixture();
  const ids = (await Promise.all(Array.from({ length: 6 }, submit))).map((r) => r.id);
  const results = await Promise.all(ids.map((id) => runs.cancel(id)));
  await runs.tick();
  expect(results.every((r) => r.cleanup === "done" && !r.lease)).toBe(true);
  expect(store.activeLeases()).toEqual([]);
  expect(docker.containersWithLabel).not.toHaveBeenCalled();
  expect(docker.snapshotImages).not.toHaveBeenCalled();
});

async function leasedProcesses(count: number) {
  const f = fixture();
  const { runs, store, context } = f;
  vi.spyOn(runs as unknown as { launch(id: string): Promise<void> }, "launch").mockImplementation(
    async (id) => {
      store.putRun({
        ...context.mustGet(id),
        state: "running",
        startedAt: new Date().toISOString(),
      });
    },
  );
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const run = await runs.submit({
      backend: "process",
      command: ["true"],
      resources: { cpus: 1, memGB: 1, gpus: 0 },
    });
    ids.push(run.id);
    await runs.tick();
  }
  expect(store.activeLeases()).toHaveLength(count);
  const cancel = async (id: string) => {
    const stopping = await runs.cancel(id);
    expect(stopping).toMatchObject({ state: "running", stopRequested: "cancel" });
    return finalize(context, stopping, "cancelled", null, null);
  };
  return { ...f, ids, cancel };
}

it("does not repeat cancellations during snapshot inspection or trajectory collection", async () => {
  const { runs, store, ids, cancel } = await leasedProcesses(6);
  const scanning = Promise.withResolvers<void>();
  const scanned = Promise.withResolvers<void>();
  vi.mocked(docker.snapshotImages).mockImplementationOnce(async (parents) => {
    scanning.resolve();
    await scanned.promise;
    return empty(parents);
  });
  const recorded = Promise.withResolvers<null>();
  const trajectory = vi
    .spyOn(runs, "trajectory")
    .mockImplementation(async (id) => (id === ids[0] ? recorded.promise : null));
  const cancellations = ids.map(cancel);
  await scanning.promise;
  await runs.tick();
  scanned.resolve();
  await Promise.all(cancellations.slice(1));
  await runs.tick();
  const pending = store.pendingCleanup().map((r) => r.id);
  recorded.resolve(null);
  const results = await Promise.all(cancellations);
  await runs.stop();
  expect(pending).toEqual([ids[0]]);
  expect(results.every((r) => r.cleanup === "done" && r.lease?.state === "released")).toBe(true);
  expect(store.activeLeases()).toEqual([]);
  expect(docker.containersWithLabel).toHaveBeenCalledTimes(6);
  expect(docker.snapshotImages).toHaveBeenCalledExactlyOnceWith(
    ids,
    expect.stringMatching(/^[0-9a-f]{12}$/),
  );
  expect(trajectory).toHaveBeenCalledTimes(6);
});

it.each(["volume", "snapshot"])(
  "keeps cleanup pending when a %s operation outlives shutdown",
  async (step) => {
    const { ids, cancel, stop } = await leasedProcesses(1);
    const [id] = ids;
    if (!id) throw new Error("No leased process");
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    if (step === "volume") {
      vi.mocked(docker.volumesWithLabel).mockResolvedValueOnce(["fixture-volume"]);
      vi.mocked(docker.removeVolume).mockImplementationOnce(async () => {
        started.resolve();
        await finish.promise;
        return true;
      });
    } else {
      vi.mocked(docker.snapshotImages).mockImplementationOnce(async (ids) => {
        started.resolve();
        await finish.promise;
        return empty(ids);
      });
    }
    const result = cancel(id);
    await started.promise;
    await stop();
    finish.resolve();
    expect(await result).toMatchObject({
      state: "cancelled",
      cleanup: "pending",
      lease: { state: "active" },
    });
  },
);
