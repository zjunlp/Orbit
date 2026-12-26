// Real SQLite, RunService and mirror loop; worker replies below are explicit transport fixtures.
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { timelineRun } from "../src/bench/timeline.ts";
import { formatRun } from "../src/cli/format.ts";
import { NodeClient, NodeError } from "../src/cluster/client.ts";
import { NodeRegistry } from "../src/cluster/registry.ts";
import { ClusterService } from "../src/cluster/service.ts";
import { createWorkerApp } from "../src/cluster/worker.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { CLUSTER_PROTOCOL, NodeResources, Run } from "../src/contracts/index.ts";
import type { AppDeps } from "../src/daemon/app.ts";
import { registerRunsRoutes } from "../src/daemon/routes/runs.ts";
import { RunService } from "../src/runs/service.ts";
import { initializeRun } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const fixtures: { home: string; store: Store; runs: RunService }[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-remote-records-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: "primary" });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: "worker",
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    cpu: { count: 8, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: home, totalGB: 1000, freeGB: 900 },
  });
  const runs = new RunService({ store, paths, probe: async () => resources });
  const primary = { home, store, runs };
  fixtures.push(primary);
  const run = Run.parse({
    id: "record-fixture",
    node: "worker",
    remote: true,
    state: "running",
    spec: { image: "fixture", command: ["true"], resources: { gpus: 0, cpus: 1, memGB: 1 } },
    image: "fixture",
    containerId: null,
    code: null,
    reason: null,
    exitCode: null,
    cleanup: "pending",
    note: "",
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:01Z",
    endedAt: null,
    lease: {
      id: "lease-fixture",
      runId: "record-fixture",
      node: "worker",
      gpuIds: [],
      cpus: 1,
      memGB: 1,
      state: "active",
      createdAt: "2026-01-01T00:00:01Z",
      releasedAt: null,
    },
  });
  store.putRun(run);
  store.putSync({
    runId: run.id,
    node: "worker",
    eventSeq: 0,
    confirmed: true,
    cancel: false,
    done: false,
  });
  const dirs = runs.dirs(run.id);
  mkdirSync(dirs.root, { recursive: true });
  mkdirSync(join(dirs.metrics, ".."), { recursive: true });
  const remote = {
    ...run,
    remote: false,
    origin: "primary",
    state: "succeeded" as const,
    cleanup: "done" as const,
    exitCode: 0,
    endedAt: "2026-01-01T00:00:02Z",
  };
  vi.spyOn(NodeClient.prototype, "info").mockResolvedValue({
    name: "worker",
    version: "fixture",
    protocol: CLUSTER_PROTOCOL,
    resources,
    leases: [],
    queued: 0,
    datasets: [],
    profiles: [],
  });
  vi.spyOn(NodeClient.prototype, "run").mockImplementation(async () => remote);
  const events = vi.spyOn(NodeClient.prototype, "events").mockResolvedValue({ events: [] });
  const raw = vi
    .spyOn(NodeClient.prototype, "raw")
    .mockResolvedValue({ size: 0, data: Buffer.alloc(0) });
  const connect = (store: Store, runs: RunService) =>
    new ClusterService({
      link: async () => new NodeClient("http://fixture.invalid", "synthetic-records-token"),
      store,
      runs,
      datasets: new DatasetRegistry(paths.datasets),
      profiles: async () => [],
      files: { nodes: paths.nodes, bundles: paths.bundles },
    });
  const cluster = connect(store, runs);
  await cluster.addNode("worker");
  async function restart() {
    await cluster.stop();
    await runs.stop();
    store.close();
    primary.store = new Store(paths.db);
    primary.runs = new RunService({
      store: primary.store,
      paths,
      probe: async () => resources,
      reconcileMs: 0,
    });
    const recovered = connect(primary.store, primary.runs);
    primary.runs.setRemote(recovered);
    await primary.runs.start();
    return { ...primary, cluster: recovered };
  }
  const app = new Hono();
  registerRunsRoutes(app, { runs, cluster, store } as AppDeps);
  return { home, store, runs, run, remote, dirs, events, raw, cluster, app, restart };
}

it.each(["restart", "legacy", "accepted", "rejected", "unknown"] as const)(
  "keeps an in-flight dispatch recoverable when removing the worker (%s)",
  async (scenario) => {
    const f = await fixture();
    await f.cluster.syncAll();
    f.runs.setRemote(f.cluster);
    const reply = Promise.withResolvers<Run>();
    const submit = vi.spyOn(NodeClient.prototype, "submit").mockReturnValue(reply.promise);
    const { id } = await f.runs.submit({
      ...f.run.spec,
      resources: { ...f.run.spec.resources, node: "worker" },
    });
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    expect(f.cluster.removeNode("worker")).toBe(true);
    expect(f.store.openSyncs()).toMatchObject([{ runId: id, confirmed: false }]);
    expect(f.runs.get(id)).toMatchObject({
      state: "starting",
      recordSync: "pending",
      lease: { state: "active" },
    });
    const finished = { ...f.remote, id, lease: null };
    if (scenario === "accepted") {
      reply.resolve(finished);
      await expect.poll(() => f.runs.get(id)?.state).toBe("lost");
      expect(f.store.getSync(id)).toMatchObject({ confirmed: true, done: false });
      expect(f.runs.get(id)).toMatchObject({ cleanup: "failed", lease: { state: "active" } });
      return;
    }
    if (scenario === "rejected") {
      reply.reject(new NodeError("declined", 400));
      await expect.poll(() => f.store.getSync(id)).toBeNull();
      expect(f.runs.get(id)).toMatchObject({ state: "queued", remote: false, lease: null });
      return;
    }
    if (scenario === "unknown") {
      reply.reject(new NodeError("reply lost", null));
      await expect.poll(() => f.runs.events(id).some((e) => e.kind === "dispatch")).toBe(true);
    }
    if (scenario === "legacy") {
      const sync = f.store.getSync(id);
      if (!sync) throw new Error("missing remote sync");
      f.store.putSync({ ...sync, done: true });
    }
    const { runs, cluster, store } = await f.restart();
    try {
      expect(store.openSyncs()).toMatchObject([{ runId: id, confirmed: false }]);
      const lookup = vi
        .mocked(NodeClient.prototype.run)
        .mockClear()
        .mockResolvedValueOnce({
          ...finished,
          state: "running",
          cleanup: "pending",
          endedAt: null,
          exitCode: null,
        })
        .mockResolvedValue(finished);
      await cluster.addNode("worker");
      await cluster.syncAll();
      expect(lookup).toHaveBeenCalledExactlyOnceWith(id);
      expect(runs.get(id)).toMatchObject({
        state: "running",
        recordSync: "pending",
        lease: { state: "active" },
      });
      await cluster.syncAll();
      expect(runs.get(id)).toMatchObject({
        state: "succeeded",
        cleanup: "done",
        recordSync: "complete",
        lease: { state: "released" },
      });
      expect(submit).toHaveBeenCalledOnce();
    } finally {
      await cluster.stop();
    }
  },
);

it.each([
  { cancel: false, failure: "UPDATE ON runs" },
  { cancel: true, failure: "INSERT ON events" },
])(
  "reconciles a rejected dispatch after a failed $failure (cancel requested: $cancel)",
  async ({ cancel, failure }) => {
    const { runs, store, cluster, run } = await fixture();
    await cluster.syncAll();
    runs.setRemote(cluster);
    const response = Promise.withResolvers<Run>();
    const submit = vi.spyOn(NodeClient.prototype, "submit").mockReturnValue(response.promise);
    vi.spyOn(NodeClient.prototype, "cancel").mockResolvedValue();
    const lookup = vi.mocked(NodeClient.prototype.run).mockResolvedValue(null);
    const { id } = await runs.submit({
      ...run.spec,
      resources: { ...run.spec.resources, node: "worker" },
    });
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    if (cancel) await runs.cancel(id);
    const before = runs.get(id);
    const changes: Run[] = [];
    runs.on("change", ({ run }) => changes.push(run));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    store.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE ${failure}
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    response.reject(new NodeError("worker declined", 400));
    await expect.poll(() => error.mock.calls[0]?.[1]).toContain("interrupted");
    expect(runs.get(id)).toEqual(before);
    expect(store.openSyncs()).toMatchObject([{ runId: id, confirmed: false, cancel }]);
    expect(changes).toEqual([]);

    store.db.exec("DROP TRIGGER interrupt");
    await cluster.syncAll();
    await runs.tick();
    expect(lookup).toHaveBeenCalledWith(id);
    expect(submit).toHaveBeenCalledOnce();
    expect(store.getSync(id)).toBeNull();
    expect(runs.get(id)).toMatchObject({
      remote: false,
      node: "primary",
      state: cancel ? "cancelled" : "queued",
      cleanup: cancel ? "done" : "pending",
      lease: null,
    });
    expect(changes[0]).toMatchObject({ id, remote: false });
    expect(changes[0]).not.toHaveProperty("recordSync");
    const kind = cancel ? "cancelled" : "requeued";
    expect(runs.events(id).filter((e) => e.kind === kind)).toHaveLength(1);
  },
);

it.each(["log", "metrics"] as const)(
  "drains a final %s backlog over bounded passes before closing sync",
  async (kind) => {
    const f = await fixture();
    const body = Buffer.from("01234567".repeat(20));
    f.raw.mockImplementation(async (_id, requested, offset) =>
      requested === kind
        ? { size: body.length, data: body.subarray(offset, offset + 8) }
        : { size: 0, data: Buffer.alloc(0) },
    );
    await f.cluster.syncAll();
    expect(readFileSync(f.dirs[kind]).length).toBe(16 * 8);
    expect(f.store.getSync(f.run.id)?.done).toBe(false);
    expect(f.runs.get(f.run.id)).toMatchObject({
      state: "succeeded",
      cleanup: "done",
      lease: { state: "released" },
    });
    expect(f.runs.deleteBlocker(f.runs.get(f.run.id) as Run)).toContain("mirrored");
    await f.cluster.syncAll();
    expect(readFileSync(f.dirs[kind])).toEqual(body);
    expect(f.store.getSync(f.run.id)?.done).toBe(true);
  },
);

it.each(["log", "metrics"] as const)(
  "never writes %s through a symlink or a hard link",
  async (kind) => {
    const f = await fixture();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const outside = join(f.home, "other-record");
    const target = f.dirs[kind];
    const body = Buffer.from("worker log and metrics");
    writeFileSync(outside, "keep");
    f.raw.mockImplementation(async (_id, requested, offset) =>
      requested === kind
        ? { size: body.length, data: body.subarray(offset) }
        : { size: 0, data: Buffer.alloc(0) },
    );
    for (const link of [symlinkSync, linkSync]) {
      link(outside, target);
      await f.cluster.syncAll();
      expect(readFileSync(outside, "utf8")).toBe("keep");
      expect(f.store.getSync(f.run.id)?.done).toBe(false);
      expect(f.runs.get(f.run.id)).toMatchObject({ cleanup: "done", lease: { state: "released" } });
      rmSync(target);
    }
    await f.cluster.syncAll();
    expect(f.store.getSync(f.run.id)?.done).toBe(true);
    expect(readFileSync(target)).toEqual(body);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  },
);

it("preserves a linked log during a recovery reset and retries the unconsumed event", async () => {
  const f = await fixture();
  vi.spyOn(console, "error").mockImplementation(() => {});
  const outside = join(f.home, "unrelated");
  writeFileSync(outside, "untouched");
  symlinkSync(outside, f.dirs.log);
  f.events.mockResolvedValue({
    events: [
      { seq: 1, runId: f.run.id, kind: "recovered", at: f.run.createdAt, message: "restart" },
    ],
  });
  await f.cluster.syncAll();
  expect(readFileSync(outside, "utf8")).toBe("untouched");
  expect(f.store.getSync(f.run.id)).toMatchObject({ done: false, eventSeq: 0 });
  rmSync(f.dirs.log);
  writeFileSync(f.dirs.log, "old");
  await f.cluster.syncAll();
  expect(readFileSync(f.dirs.log, "utf8")).toBe("");
  expect(f.store.getSync(f.run.id)).toMatchObject({ done: true, eventSeq: 1 });
});

it.each(["file", "parent", "metrics"] as const)(
  "rejects a changed %s while awaiting worker bytes",
  async (part) => {
    const f = await fixture();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const kind = part === "metrics" ? "metrics" : "log";
    const local = f.dirs[kind];
    const changed = part === "parent" ? f.dirs.root : local;
    const body = Buffer.from("old plus new");
    writeFileSync(local, "old");
    let swapped = false;
    f.raw.mockImplementation(async (_id, requested, offset) => {
      if (requested !== kind) return { size: 0, data: Buffer.alloc(0) };
      if (!swapped) {
        swapped = true;
        renameSync(changed, `${changed}-original`);
        if (part === "parent") mkdirSync(f.dirs.orbit, { recursive: true });
        writeFileSync(local, "new");
      }
      return { size: body.length, data: body.subarray(offset) };
    });
    await f.cluster.syncAll();
    expect(swapped).toBe(true);
    expect(readFileSync(local, "utf8")).toBe("new");
    expect(f.store.getSync(f.run.id)?.done).toBe(false);
    await f.cluster.syncAll();
    expect(readFileSync(local, "utf8")).toBe("new");
    expect(f.store.getSync(f.run.id)?.done).toBe(false);
    renameSync(changed, `${changed}-unrelated`);
    renameSync(`${changed}-original`, changed);
    await f.cluster.syncAll();
    expect(f.store.getSync(f.run.id)?.done).toBe(true);
    expect(readFileSync(local)).toEqual(body);
  },
);

it("bounds concurrent transfers across a backlog and snapshots registrations once per pass", async () => {
  const f = await fixture();
  const base = f.store.getSync(f.run.id);
  if (!base) throw new Error("missing fixture");
  for (let i = 1; i < 35; i++) {
    const id = `run-${i}`;
    f.store.putRun({ ...f.run, id, lease: null });
    f.store.putSync({ ...base, runId: id });
    mkdirSync(f.runs.dirs(id).orbit, { recursive: true });
  }
  const entries = vi.spyOn(NodeRegistry.prototype, "list");
  const release = Promise.withResolvers<void>();
  const run = vi.mocked(NodeClient.prototype.run).mockImplementation(async (id) => {
    await release.promise;
    return { ...f.remote, id, lease: null };
  });
  const sync = f.cluster.syncAll();
  expect(f.cluster.syncAll()).toBe(sync);
  expect(run).toHaveBeenCalledTimes(8);
  release.resolve();
  await sync;
  expect(entries).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledTimes(35);
  expect(f.store.openSyncs()).toEqual([]);
});

it.each([false, true])(
  "keeps the replacement worker's lease when an older mirror batch drains (cancel: %s)",
  async (cancel) => {
    const { cluster, store, runs, run, remote } = await fixture();
    await cluster.syncAll();
    runs.setRemote(cluster);
    const info = vi.mocked(NodeClient.prototype.info);
    const backup = { ...(await info.mock.results[0]?.value), name: "backup" };
    info.mockResolvedValueOnce(backup);
    await cluster.addNode("backup");
    const first = Promise.withResolvers<Run>();
    const submit = vi
      .spyOn(NodeClient.prototype, "submit")
      .mockResolvedValue(remote)
      .mockReturnValueOnce(first.promise);
    vi.spyOn(NodeClient.prototype, "cancel").mockResolvedValue();
    const { id } = await runs.submit({ ...run.spec, manual: true });
    await runs.place(id, { mode: "target", node: "worker" });
    await expect.poll(() => submit.mock.calls.length).toBe(1);
    const lookup = vi.mocked(NodeClient.prototype.run).mockClear();
    await cluster.syncAll();
    expect(lookup).not.toHaveBeenCalled();
    const sync = store.getSync(id);
    if (!sync) throw new Error("missing dispatch");
    // Hold all transfer slots ahead of the pending dispatch in run ID order.
    for (let i = 0; i < 8; i++) {
      const key = `0-hold-${i}`;
      store.putRun({ ...run, id: key, lease: null });
      store.putSync({ ...sync, runId: key, confirmed: true });
      mkdirSync(runs.dirs(key).orbit, { recursive: true });
    }
    const release = Promise.withResolvers<void>();
    lookup.mockImplementation(async (key) => {
      if (key === id) return null;
      await release.promise;
      return { ...remote, id: key, lease: null };
    });
    const pass = cluster.syncAll();
    try {
      expect(lookup).toHaveBeenCalledTimes(8);
      runs.setNote(id, "review");
      runs.setFolder([id], "attempts");
      first.reject(new NodeError("declined", 400));
      await expect.poll(() => store.getSync(id)).toBeNull();
      info.mockResolvedValue(backup);
      submit.mockResolvedValue({ ...remote, id, node: "backup", lease: null });
      await runs.place(id, { mode: "target", node: "backup" });
      await expect.poll(() => store.getSync(id)?.confirmed).toBe(true);
      if (cancel) await runs.cancel(id);
    } finally {
      release.resolve();
      await pass;
    }
    expect(lookup).not.toHaveBeenCalledWith(id);
    expect(store.getSync(id)).toMatchObject({ node: "backup", confirmed: true, cancel });
    expect(runs.get(id)).toMatchObject({
      state: "starting",
      node: "backup",
      lease: { state: "active" },
      cleanup: "pending",
      note: "review",
      folder: "attempts",
      stopRequested: cancel ? "cancel" : null,
    });
    expect(submit).toHaveBeenCalledTimes(2);
  },
);

it("honors a confirmation received while waiting for a missing-Run reply", async () => {
  const { cluster, store, runs, run } = await fixture();
  const { id } = run;
  const sync = store.getSync(id);
  if (!sync) throw new Error("missing dispatch");
  store.putRun({ ...run, state: "starting", startedAt: null });
  store.putSync({ ...sync, confirmed: false });
  const reply = Promise.withResolvers<Run | null>();
  vi.mocked(NodeClient.prototype.run).mockReturnValueOnce(reply.promise);
  const pass = cluster.syncAll();
  store.putSync({ ...sync, confirmed: true });
  await runs.cancel(id);
  reply.resolve(null);
  await pass;
  expect(runs.get(id)).toMatchObject({
    state: "lost",
    cleanup: "failed",
    lease: { state: "active" },
    stopRequested: "cancel",
  });
  expect(store.getSync(id)).toMatchObject({ confirmed: true, cancel: true, done: false });
});

it.each(["missing Run", "disconnection", "events", "events error"])(
  "ignores delayed %s after another handoff to the same worker",
  async (stage) => {
    const { cluster, store, runs, run, dirs, remote, events } = await fixture();
    const { id } = run;
    runs.setRemote(cluster);
    const sync = store.getSync(id);
    if (!sync) throw new Error("missing dispatch");
    store.putSync({ ...sync, confirmed: false });
    store.putRun({
      ...run,
      state: "starting",
      startedAt: null,
      placement: { mode: "target", node: "worker" },
    });
    initializeRun(dirs);
    writeFileSync(dirs.log, "preserve");
    const reply = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    if (stage.startsWith("events")) {
      events.mockImplementationOnce(async () => {
        entered.resolve();
        await reply.promise;
        if (stage === "events error") throw new Error("old event failure");
        return {
          events: [
            { runId: id, seq: 1, at: run.createdAt, kind: "recovered", message: "old reset" },
          ],
        };
      });
    } else {
      vi.mocked(NodeClient.prototype.run).mockImplementationOnce(async () => {
        entered.resolve();
        await reply.promise;
        if (stage === "disconnection") throw new NodeError("old connection closed", null);
        return null;
      });
    }
    const submit = vi.spyOn(NodeClient.prototype, "submit").mockResolvedValue(remote);
    const pass = cluster.syncAll();
    try {
      await entered.promise;
      runs.requeueRemote(id, "initial submission declined");
      await expect.poll(() => store.getSync(id)?.confirmed).toBe(true);
    } finally {
      reply.resolve();
      await pass;
    }
    expect(runs.get(id)).toMatchObject({ state: "starting", lease: { state: "active" } });
    expect(store.getSync(id)).toMatchObject({ confirmed: true, eventSeq: 0, done: false });
    expect(readFileSync(dirs.log, "utf8")).toBe("preserve");
    expect(submit).toHaveBeenCalledOnce();
    await cluster.syncAll();
    expect(runs.get(id)).toMatchObject({ state: "succeeded", recordSync: "complete" });
  },
);

it("recovers from a failed sync query and reports a repeated transfer problem once until recovery", async () => {
  const f = await fixture();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const open = vi.spyOn(f.store, "openSyncs").mockImplementation(() => {
    throw new Error("fixture disk error");
  });
  await f.cluster.syncAll();
  await f.cluster.syncAll();
  expect(open).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalledOnce();
  open.mockRestore();
  const response = vi
    .mocked(NodeClient.prototype.run)
    .mockResolvedValue({ ...f.remote, id: "other" });
  await f.cluster.syncAll();
  await f.cluster.syncAll();
  expect(error).toHaveBeenCalledTimes(2);
  expect(f.runs.get(f.run.id)).toMatchObject({ state: "running", lease: { state: "active" } });
  response.mockResolvedValue(f.remote);
  f.events.mockResolvedValueOnce({
    events: [
      { seq: 1, runId: "other", kind: "recovered", at: f.run.createdAt, message: "wrong Run" },
    ],
  });
  writeFileSync(f.dirs.log, "kept");
  await f.cluster.syncAll();
  expect(readFileSync(f.dirs.log, "utf8")).toBe("kept");
  expect(f.store.getSync(f.run.id)).toMatchObject({ eventSeq: 0, done: false });
  expect(error).toHaveBeenCalledTimes(3);
  await f.cluster.syncAll();
  expect(f.store.getSync(f.run.id)?.done).toBe(true);
});

it("keeps no-progress reads and vanished runs pending instead of treating them as EOF", async () => {
  const f = await fixture();
  f.raw.mockResolvedValue({ size: 20, data: Buffer.alloc(0) });
  await f.cluster.syncAll();
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  f.raw.mockResolvedValue(null);
  await f.cluster.syncAll();
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  f.cluster.removeNode("worker");
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  expect(f.runs.get(f.run.id)?.state).toBe("succeeded");
});

it("pairs a terminal event arriving during paging with the latest state and drains later cleanup", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const event = (seq: number, kind: string) => ({ seq, kind, runId: id, at, message: kind });
  const notifications: string[] = [];
  f.runs.on("change", ({ run, event }) => {
    if (event?.kind === run.state && run.state === "succeeded") notifications.push(run.id);
  });
  vi.mocked(NodeClient.prototype.run).mockResolvedValueOnce({
    ...f.remote,
    state: "running",
    cleanup: "pending",
    endedAt: null,
    exitCode: null,
  });
  f.events
    .mockResolvedValueOnce({ events: [event(1, "resource_sample")], next: 1, through: 2 })
    .mockResolvedValueOnce({
      events: [event(2, "resource_sample"), event(3, "succeeded")],
      next: null,
      through: 3,
    })
    .mockResolvedValueOnce({ events: [event(4, "cleanup")], next: null, through: 4 });
  await f.cluster.syncAll();
  expect(notifications).toEqual([id]);
  expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 3 });
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: true, eventSeq: 4 });
  expect(f.runs.events(id).filter((event) => event.kind === "cleanup")).toHaveLength(1);
  expect(notifications).toEqual([id]);
});

it("keeps a newer trajectory and token count when an older worker page arrives", async () => {
  const f = await fixture();
  const { id } = f.run;
  f.runs.applyRemote(id, f.remote, []);
  const trajectory = {
    schema: "ATIF-v1.7" as const,
    completeness: "complete" as const,
    steps: 2,
    importer: { name: "fixture", version: 1 },
    digest: "b".repeat(64),
  };
  const tokens = {
    input: 12,
    output: 3,
    cachedInput: null,
    cacheWrite: null,
    reasoning: null,
    calls: 1,
    source: "session" as const,
  };
  f.events.mockImplementationOnce(async () => {
    f.store.putRun({ ...(f.store.getRun(id) as Run), trajectory, tokens });
    return { events: [], through: 0, next: null };
  });
  await f.cluster.syncAll();
  expect(f.runs.get(id)).toMatchObject({ trajectory, tokens, recordSync: "complete" });
});

it("measures only local mirror bytes after record completion and includes them in folder totals", async () => {
  const f = await fixture();
  const { id } = f.run;
  f.store.putRun({ ...f.run, folder: "remote" });
  const worker = { ...f.remote, sizeBytes: 8_000_000 };
  vi.mocked(NodeClient.prototype.run).mockResolvedValue(worker);
  const log = Buffer.from("mirrored output 中文\n");
  const metrics = Buffer.from('{"n":42}\n');
  f.raw.mockImplementation(async (_run, kind, offset) => {
    const body = kind === "metrics" ? metrics : log;
    return { size: body.length, data: body.subarray(offset) };
  });
  f.raw.mockRejectedValueOnce(new Error("not yet available"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await f.cluster.syncAll();
  expect(f.runs.get(id)).toMatchObject({ recordSync: "pending", sizeBytes: null });
  await f.cluster.syncAll();
  expect(f.runs.get(id)?.recordSync).toBe("complete");
  const bytes = log.byteLength + metrics.byteLength;
  await expect.poll(() => f.runs.get(id)?.sizeBytes).toBe(bytes);
  expect(formatRun(f.runs.get(id) as Run)).toContain("(local mirror)");
  expect(f.store.folders()).toMatchObject([{ path: "remote", sizeBytes: bytes }]);
  expect(f.runs.events(id).filter((e) => e.kind === "records")).toHaveLength(1);
});

it("refreshes trajectory metadata rebuilt after the worker state was read", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const trajectory = {
    schema: "ATIF-v1.7" as const,
    completeness: "complete" as const,
    steps: 12,
    importer: { name: "fixture", version: 1 },
    digest: "a".repeat(64),
  };
  vi.mocked(NodeClient.prototype.run)
    .mockResolvedValueOnce(f.remote)
    .mockResolvedValueOnce({ ...f.remote, trajectory });
  f.events.mockResolvedValueOnce({
    events: [{ runId: id, seq: 3, at, kind: "trajectory", message: "trajectory rebuilt" }],
    next: null,
    through: 3,
  });
  await f.cluster.syncAll();
  expect(f.runs.get(id)).toMatchObject({ trajectory, recordSync: "complete" });
});

it("leaves a terminal page pending if the refreshed state cannot confirm the event", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const running = {
    ...f.remote,
    state: "running" as const,
    cleanup: "pending" as const,
    endedAt: null,
    exitCode: null,
  };
  vi.mocked(NodeClient.prototype.run).mockResolvedValueOnce(running).mockResolvedValueOnce(running);
  f.events.mockResolvedValue({
    events: [{ runId: id, seq: 1, at, kind: "succeeded", message: "done" }],
    next: null,
    through: 1,
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 0 });
  expect(f.raw).not.toHaveBeenCalled();
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: true, eventSeq: 1 });
});

it("refuses a shrinking worker range before committing the final page", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const event = { runId: id, seq: 1, at, kind: "resource_sample", message: "1" };
  f.events
    .mockResolvedValueOnce({ events: [event], next: 1, through: 4 })
    .mockResolvedValueOnce({ events: [], next: null, through: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 1 });
  expect(f.raw).not.toHaveBeenCalled();
});

it("resumes committed sample pages after restart and processes later recovery before reading logs", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const event = (seq: number, kind: string) => ({ seq, kind, runId: id, at, message: String(seq) });
  const samples = [10, 30, 40].map((seq) => event(seq, "resource_sample"));
  const changes: (string | undefined)[] = [];
  f.runs.on("change", ({ event }) => changes.push(event?.kind));
  vi.spyOn(console, "error").mockImplementation(() => {});
  writeFileSync(f.dirs.log, "before recovery");
  f.events
    .mockResolvedValueOnce({ events: samples, through: 75, next: 40 })
    .mockRejectedValueOnce(new Error("interrupted after first page"))
    .mockResolvedValueOnce({
      events: [event(60, "recovered"), event(75, "succeeded")],
      through: 75,
      next: null,
    });
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 40 });
  expect(f.runs.get(id)).toMatchObject({
    cleanup: "done",
    lease: { state: "released" },
    recordSync: "pending",
  });
  expect(changes).toEqual([undefined]);
  expect(f.raw).not.toHaveBeenCalled();
  expect(readFileSync(f.dirs.log, "utf8")).toBe("before recovery");
  const { runs, cluster, store } = await f.restart();
  try {
    runs.on("change", ({ event }) => changes.push(event?.kind));
    const body = Buffer.from("after recovery");
    f.raw.mockImplementation(async (_id, kind, offset) => {
      if (kind === "metrics") return { size: 0, data: Buffer.alloc(0) };
      return { size: body.length, data: body.subarray(offset) };
    });
    await cluster.addNode("worker");
    await cluster.syncAll();
    expect(f.events.mock.calls.map((call) => call[1])).toEqual([0, 40, 40]);
    expect(store.getSync(id)).toMatchObject({ done: true, eventSeq: 75 });
    expect(runs.get(id)?.recordSync).toBe("complete");
    expect(
      runs
        .events(id)
        .filter((e) => e.kind === "resource_sample")
        .map((e) => e.message),
    ).toEqual(["10", "30", "40"]);
    expect(changes.filter((kind) => kind === "succeeded")).toHaveLength(1);
    expect(readFileSync(f.dirs.log, "utf8")).toBe("after recovery");
  } finally {
    await cluster.stop();
  }
});

it("limits the event backlog per pass and waits for the last page before completing records", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  f.events.mockImplementation(async (_id, after) => {
    const seq = after + 10;
    return {
      events: [{ seq, kind: "resource_sample", runId: id, at, message: String(seq) }],
      next: seq < 170 ? seq : null,
      through: 170,
    };
  });
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 160 });
  expect(f.raw).not.toHaveBeenCalled();
  await f.cluster.syncAll();
  expect(f.store.getSync(id)).toMatchObject({ done: true, eventSeq: 170 });
  expect(f.runs.events(id).filter((e) => e.kind === "resource_sample")).toHaveLength(17);
});

it("rejects invalid event cursors before resetting logs or advancing a mirror", async () => {
  const f = await fixture();
  const { id, createdAt: at } = f.run;
  const e = { runId: id, seq: 3, at, kind: "recovered", message: "restart" };
  writeFileSync(f.dirs.log, "kept");
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const reply of [
    { events: [e, e], next: null, through: 3 },
    { events: [e], next: 4, through: 5 },
    { events: [e], next: null, through: 5 },
    { events: [], next: 0, through: 5 },
  ]) {
    f.events.mockResolvedValueOnce(reply);
    await f.cluster.syncAll();
    expect(f.store.getSync(id)).toMatchObject({ done: false, eventSeq: 0 });
    expect(readFileSync(f.dirs.log, "utf8")).toBe("kept");
  }
  expect(f.raw).not.toHaveBeenCalled();
});

it("accepts cleanup before a record transfer fails and does not replay a recovery reset", async () => {
  const f = await fixture();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  f.events.mockImplementation(async (_id, after) => ({
    events:
      after < 1
        ? [
            {
              seq: 1,
              runId: f.run.id,
              kind: "recovered",
              at: f.run.createdAt,
              message: "fixture restart",
            },
          ]
        : [],
  }));
  const body = Buffer.from("new worker log after restart");
  writeFileSync(f.dirs.log, "previous incarnation");
  let attempt = 0;
  f.raw.mockImplementation(async (_id, kind, offset) => {
    if (kind === "metrics") return { size: 0, data: Buffer.alloc(0) };
    if (++attempt === 2) throw new Error("synthetic transfer interruption");
    return { size: body.length, data: body.subarray(offset, offset + 8) };
  });
  await f.cluster.syncAll();
  expect(error).toHaveBeenCalled();
  expect(f.runs.get(f.run.id)).toMatchObject({ cleanup: "done", lease: { state: "released" } });
  expect(f.store.getSync(f.run.id)).toMatchObject({ done: false, eventSeq: 1 });
  expect(readFileSync(f.dirs.log).toString()).toBe(body.subarray(0, 8).toString());
  f.raw.mockClear();
  await f.cluster.syncAll();
  expect(f.raw.mock.calls.find((call) => call[1] === "log")?.[2]).toBe(8);
  expect(readFileSync(f.dirs.log)).toEqual(body);
  expect(f.runs.events(f.run.id).filter((event) => event.kind === "recovered")).toHaveLength(1);
});

it("projects sync progress through API, CLI and change events and withholds log EOF until complete", async () => {
  const f = await fixture();
  const feedback = { path: "trace.json", bytes: 12, digest: `sha256:${"0".repeat(64)}` };
  f.runs.applyRemote(f.run.id, { ...f.remote, feedback }, []);
  expect(f.runs.get(f.run.id)).toMatchObject({ feedback });
  writeFileSync(f.dirs.log, "partial\n");
  expect(f.runs.get(f.run.id)).toMatchObject({ recordSync: "pending" });
  expect(f.runs.storeList({})[0]).toMatchObject({ recordSync: "pending" });
  expect(formatRun(f.runs.get(f.run.id) as Run)).toContain("records are still syncing");
  expect(await (await f.app.request(`/runs/${f.run.id}/logs`)).json()).toMatchObject({
    text: "partial\n",
    eof: false,
  });
  const changes: Run[] = [];
  f.runs.on("change", ({ run }) => changes.push(run));
  await f.cluster.syncAll();
  expect(changes.at(-1)).toMatchObject({ recordSync: "complete" });
  expect(await (await f.app.request(`/runs/${f.run.id}`)).json()).toMatchObject({
    recordSync: "complete",
  });
  expect(await (await f.app.request(`/runs/${f.run.id}/logs`)).json()).toMatchObject({ eof: true });
  const value = f.runs.get(f.run.id) as Run;
  f.store.putRun(value);
  f.store.deleteSync(value.id);
  expect(f.runs.get(value.id)).toMatchObject({ recordSync: "unknown" });
  expect(await (await f.app.request(`/runs/${f.run.id}/logs`)).json()).toMatchObject({
    eof: false,
  });
});

it.each([false, true])(
  "mirrors failed after-phase timing independently of the main outcome (lost: %s)",
  async (lost) => {
    const { run, remote, store, runs, cluster, app } = await fixture();
    const spec = { ...run.spec, after: { command: ["false"], timeoutMin: 1 } };
    store.putRun(Run.parse({ ...run, spec }));
    const startedAt = "2026-01-01T00:00:01.300Z";
    const endedAt = "2026-01-01T00:00:01.800Z";
    const phase = { name: "finalize", attempts: 1, startedAt, deadlineAt: "2026-01-01T00:01:02Z" };
    const pending = Run.parse({
      ...run,
      spec,
      remote: false,
      origin: "primary",
      after: { state: "running", startedAt, endedAt: null, exitCode: null, reason: null },
      phases: [{ ...phase, state: "running" }],
    });
    const failure = { state: "failed", startedAt, endedAt, reason: "exit code 1" };
    const finished = Run.parse({
      ...remote,
      spec,
      after: { ...failure, exitCode: 1 },
      phases: [{ ...phase, ...failure }],
    });
    vi.mocked(NodeClient.prototype.run).mockResolvedValueOnce(pending).mockResolvedValue(finished);
    await cluster.syncAll();
    expect(runs.get(run.id)).toMatchObject({ after: pending.after, phases: pending.phases });
    if (lost) runs.loseRemote(run.id, "worker removed");
    await cluster.syncAll();
    const saved = Run.parse(await (await app.request(`/runs/${run.id}`)).json());
    expect(saved).toMatchObject({
      state: lost ? "lost" : "succeeded",
      exitCode: lost ? null : 0,
      cleanup: "done",
      recordSync: "complete",
      after: finished.after,
      phases: finished.phases,
    });
    expect(timelineRun(saved, [], []).measurement).toMatchObject({
      after: { state: "failed", exitCode: 1, startedAt, endedAt },
      phases: [{ ...phase, state: "failed", endedAt }],
    });
    expect(runs.applyRemote(run.id, pending, [])).toEqual(saved);
  },
);

it("keeps cleanup current even when fetching events fails", async () => {
  const f = await fixture();
  vi.spyOn(console, "error").mockImplementation(() => {});
  f.events.mockRejectedValue(new Error("synthetic events interruption"));
  await f.cluster.syncAll();
  expect(f.runs.get(f.run.id)).toMatchObject({
    cleanup: "done",
    lease: { state: "released" },
    recordSync: "pending",
  });
  expect(f.raw).not.toHaveBeenCalled();
});

it.each([true, false, undefined])(
  "handles zero-length files with existence evidence %s",
  async (exists) => {
    const f = await fixture();
    writeFileSync(f.dirs.log, "retained evidence\n");
    f.raw.mockResolvedValue({
      size: 0,
      data: Buffer.alloc(0),
      ...(exists === undefined ? {} : { exists }),
    });
    await f.cluster.syncAll();
    expect(readFileSync(f.dirs.log, "utf8")).toBe(exists === true ? "" : "retained evidence\n");
    expect(f.store.getSync(f.run.id)?.done).toBe(true);
  },
);

it.each([null, "", "-1", "NaN", "1.5", "9007199254740992"])(
  "rejects invalid worker byte size %s",
  async (size) => {
    const client = new NodeClient("http://fixture.invalid", "synthetic-token");
    vi.spyOn(client, "request").mockResolvedValue(
      new Response("", { headers: size === null ? {} : { "x-orbit-size": size } }),
    );
    await expect(client.raw("fixture", "log", 0, 4)).rejects.toThrow("invalid log byte range");
  },
);

it.each(["invalid header", "oversized range", "missing"] as const)(
  "cancels a streaming %s without draining excess data",
  async (scenario) => {
    const client = new NodeClient("http://fixture.invalid", "synthetic-token");
    let reads = 0;
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(Buffer.from("abcd"));
        if (++reads === 100) controller.close();
      },
      cancel,
    });
    const response = new Response(body, {
      headers: { "x-orbit-size": scenario === "invalid header" ? "-1" : "100" },
      status: scenario === "missing" ? 404 : 200,
    });
    vi.spyOn(client, "request").mockResolvedValue(response);
    const read = client.raw("fixture", "log", 0, 5);
    if (scenario === "missing") expect(await read).toBeNull();
    else await expect(read).rejects.toThrow("invalid log byte range");
    expect(cancel).toHaveBeenCalledOnce();
    expect(reads).toBeLessThanOrEqual(3);
  },
);

it("rejects oversized range bodies while accepting a short read for continuation", async () => {
  const client = new NodeClient("http://fixture.invalid", "synthetic-token");
  const response = vi.spyOn(client, "request");
  response.mockResolvedValueOnce(new Response("12345", { headers: { "x-orbit-size": "10" } }));
  await expect(client.raw("fixture", "log", 0, 4)).rejects.toThrow("invalid log byte range");
  response.mockResolvedValueOnce(new Response("1234", { headers: { "x-orbit-size": "3" } }));
  await expect(client.raw("fixture", "log", 0, 4)).rejects.toThrow("invalid log byte range");
  response.mockResolvedValueOnce(
    new Response("12", { headers: { "x-orbit-size": "10", "x-orbit-file-exists": "1" } }),
  );
  expect(await client.raw("fixture", "log", 0, 4)).toEqual({
    size: 10,
    exists: true,
    data: Buffer.from("12"),
  });
});

it("supports paged and legacy event requests on a worker without exposing local Runs", async () => {
  const f = await fixture();
  const { id } = f.run;
  const app = createWorkerApp({
    runs: f.runs,
    datasets: new DatasetRegistry(join(f.home, "datasets.json")),
    profiles: async () => [],
    bundles: join(f.home, "bundles"),
    token: () => "synthetic-token",
  });
  const read = (query: string) =>
    app.request(`/cluster/v1/runs/${id}/events?${query}`, {
      headers: { authorization: "Bearer synthetic-token" },
    });
  expect((await read("limit=2")).status).toBe(404);
  f.store.putRun(f.remote);
  const first = f.store.addEvent(id, "running", "started");
  f.store.addEvent("other", "note", "different Run");
  const last = f.store.addEvent(id, "succeeded", "finished");
  expect(await (await read("after=0")).json()).toEqual({ events: [first, last] });
  expect(await (await read("after=0&limit=1")).json()).toEqual({
    events: [first],
    next: first.seq,
    through: last.seq,
  });
  expect(await (await read(`after=${first.seq}&limit=1`)).json()).toEqual({
    events: [last],
    next: null,
    through: last.seq,
  });
  for (const query of ["limit=0", "limit=1001", "limit=bad", "after=-1&limit=2"])
    expect((await read(query)).status).toBe(400);
});

it("serves exact worker byte ranges, distinguishes missing files and preserves read failures", async () => {
  const f = await fixture();
  f.store.putRun(f.remote);
  const app = createWorkerApp({
    runs: f.runs,
    datasets: new DatasetRegistry(join(f.home, "datasets.json")),
    profiles: async () => [],
    bundles: join(f.home, "bundles"),
    token: () => "synthetic-token",
  });
  const read = (query = "offset=2&limit=4") =>
    app.request(`/cluster/v1/runs/${f.run.id}/raw/log?${query}`, {
      headers: { authorization: "Bearer synthetic-token" },
    });
  const missing = await read();
  expect(missing.headers.get("x-orbit-file-exists")).toBe("0");
  writeFileSync(f.dirs.log, "0123456789");
  for (const query of [
    "offset=1.5",
    "offset=-1",
    "offset=9007199254740992",
    "limit=Infinity",
    "limit=0",
  ])
    expect((await read(query)).status).toBe(400);
  const range = await read();
  expect(range.headers.get("x-orbit-size")).toBe("10");
  expect(range.headers.get("x-orbit-file-exists")).toBe("1");
  expect(await range.text()).toBe("2345");
  writeFileSync(f.dirs.log, "");
  expect((await read()).headers.get("x-orbit-file-exists")).toBe("1");
  rmSync(f.dirs.log);
  mkdirSync(f.dirs.log);
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await read()).status).toBe(500);
});

it.each(["handshake", "bundle lookup"])(
  "does not submit after a cancellation during %s",
  async (stage) => {
    const f = await fixture();
    const { id } = f.run;
    const agentBundle = join(f.home, "bundle");
    mkdirSync(agentBundle);
    writeFileSync(join(agentBundle, "fixture"), "fixture");
    const run: Run = {
      ...f.run,
      state: "starting",
      startedAt: null,
      spec: { ...f.run.spec, agentBundle },
    };
    f.store.putRun(run);
    f.store.putSync({
      runId: id,
      node: run.node,
      eventSeq: 0,
      confirmed: false,
      cancel: false,
      done: false,
    });
    const submit = vi.spyOn(NodeClient.prototype, "submit").mockResolvedValue(f.remote);
    const hasBundle = vi.spyOn(NodeClient.prototype, "hasBundle").mockImplementation(async () => {
      await f.runs.cancel(id);
      return false;
    });
    const putBundle = vi
      .spyOn(NodeClient.prototype, "putBundle")
      .mockImplementation(async (_, body) => {
        body.resume();
      });
    if (stage === "handshake") {
      const info = vi.mocked(NodeClient.prototype.info);
      const response = await info.mock.results[0]?.value;
      info.mockImplementationOnce(async () => {
        await f.runs.cancel(id);
        return response;
      });
    }
    const result = await f.cluster.dispatch(run);
    expect(f.store.getSync(id)?.cancel).toBe(true);
    expect(result).toMatchObject({ ok: false, kind: "unreachable" });
    expect(hasBundle).toHaveBeenCalledTimes(stage === "handshake" ? 0 : 1);
    expect(putBundle).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it.each([
  [new TypeError("truncated response"), "unknown"],
  [new NodeError("worker failure", 500), "unknown"],
  [new NodeError("rejected", 400), "rejected"],
])("preserves uncertain acceptance on a broken submit reply (%s)", async (error, kind) => {
  const f = await fixture();
  vi.spyOn(NodeClient.prototype, "submit").mockRejectedValue(error);
  expect(await f.cluster.dispatch(f.run)).toMatchObject({ ok: false, kind });
});
