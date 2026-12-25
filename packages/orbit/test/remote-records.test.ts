// Real SQLite, RunService and mirror loop; worker replies below are explicit transport fixtures.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { timelineRun } from "../src/bench/timeline.ts";
import { formatRun } from "../src/cli/format.ts";
import { NodeClient, NodeError } from "../src/cluster/client.ts";
import { ClusterService } from "../src/cluster/service.ts";
import { createWorkerApp } from "../src/cluster/worker.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { CLUSTER_PROTOCOL, NodeResources, Run } from "../src/contracts/index.ts";
import type { AppDeps } from "../src/daemon/app.ts";
import { registerRunsRoutes } from "../src/daemon/routes/runs.ts";
import { RunService } from "../src/runs/service.ts";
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
  const events = vi.spyOn(NodeClient.prototype, "events").mockResolvedValue([]);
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

it("accepts cleanup before a record transfer fails and does not replay a recovery reset", async () => {
  const f = await fixture();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  f.events.mockImplementation(async (_id, after) =>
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
  );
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
  const read = () =>
    app.request(`/cluster/v1/runs/${f.run.id}/raw/log?offset=2&limit=4`, {
      headers: { authorization: "Bearer synthetic-token" },
    });
  const missing = await read();
  expect(missing.headers.get("x-orbit-file-exists")).toBe("0");
  writeFileSync(f.dirs.log, "0123456789");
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

it.each([
  [new TypeError("truncated response"), "unknown"],
  [new NodeError("worker failure", 500), "unknown"],
  [new NodeError("rejected", 400), "rejected"],
])("preserves uncertain acceptance on a broken submit reply (%s)", async (error, kind) => {
  const f = await fixture();
  vi.spyOn(NodeClient.prototype, "submit").mockRejectedValue(error);
  expect(await f.cluster.dispatch(f.run)).toMatchObject({ ok: false, kind });
});
