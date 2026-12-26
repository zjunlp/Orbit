// Real RunService, cluster removal and SQLite; worker replies and dispatch are explicit doubles.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatRun } from "../src/cli/format.ts";
import { NodeRegistry } from "../src/cluster/registry.ts";
import { ClusterService } from "../src/cluster/service.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import { Lease, NodeResources, Run } from "../src/contracts/index.ts";
import type { RunContext } from "../src/runs/context.ts";
import { remoteAdmission } from "../src/runs/placement.ts";
import { dispatchRemote, placeRemote } from "../src/runs/remote.ts";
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
});
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-remote-cleanup-"));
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
  const cancel = vi.fn(async () => {});
  runs.setRemote({ nodes: () => [], dispatch: async () => ({ ok: true }), cancel });
  fixtures.push({ home, store, runs });
  const run = Run.parse({
    id: "remote-fixture",
    node: "worker",
    remote: true,
    state: "running",
    spec: { image: "fixture", command: ["true"], resources: { gpus: 0, cpus: 1, memGB: 8 } },
    image: "fixture",
    containerId: "fixture-container",
    code: null,
    reason: null,
    exitCode: null,
    cleanup: "pending",
    note: "",
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:01Z",
    endedAt: null,
    lease: Lease.parse({
      id: "lease-remote",
      runId: "remote-fixture",
      node: "worker",
      gpuIds: [],
      cpus: 1,
      memGB: 8,
      state: "active",
      createdAt: "2026-01-01T00:00:01Z",
      releasedAt: null,
    }),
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
  return { home, paths, store, runs, run, resources, cancel };
}

it("keeps pending worker reservations separate from completed record transfers", () => {
  const { store, run } = fixture();
  const sync = store.getSync(run.id);
  if (!sync || !run.lease) throw new Error("missing initial worker record");
  for (const [id, local, done, released] of [
    ["accepted", false, false, false],
    ["records-only", false, false, true],
    ["closed", false, true, false],
    ["local", true, false, false],
  ] as const) {
    const lease = { ...run.lease, id: `lease-${id}`, runId: id };
    if (released) lease.state = "released";
    store.putRun({ ...run, id, remote: !local, lease });
    store.putSync({ ...sync, runId: id, done });
  }
  store.putSync({ ...sync, confirmed: false, cancel: true });
  const get = vi.spyOn(store, "getRun");
  const held = store.activeRemoteLeases();
  expect(held.map((r) => r.id)).toEqual(["accepted", run.id]);
  expect(held[1]).toEqual({ id: run.id, node: run.node, state: run.state, lease: run.lease });
  expect(get).not.toHaveBeenCalled();
  const version = store.remoteRevision;
  store.deleteSync(run.id);
  expect(store.remoteRevision).toBeGreaterThan(version);
  expect(store.activeRemoteLeases().map((r) => r.id)).toEqual(["accepted"]);
});

function placementFixture() {
  const f = fixture();
  const { id } = f.run;
  f.store.deleteSync(id);
  const run: Run = {
    ...f.run,
    node: "primary",
    remote: false,
    state: "queued",
    lease: null,
    startedAt: null,
    containerId: null,
  };
  f.store.putRun(run);
  const ctx = (f.runs as unknown as { context: RunContext }).context;
  ctx.tick = async () => {};
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  f.runs.setRemote({ nodes: () => [], dispatch, cancel: f.cancel });
  return { ...f, id, dispatch, place: () => placeRemote(ctx, run, "worker", []) };
}

it("does not dispatch a placement rolled back by its caller", () => {
  const f = placementFixture();
  expect(() =>
    f.store.tx(() => {
      f.place();
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(f.store.getSync(f.id)).toBeNull();
  expect(f.runs.get(f.id)).toMatchObject({ state: "queued", lease: null });
  expect(f.dispatch).not.toHaveBeenCalled();
});

it("dispatches committed placement despite a failing subscriber", async () => {
  const f = placementFixture();
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "placed") throw new Error("listener failed");
  });
  expect(f.place).toThrow("after-commit callback failed");
  await vi.waitFor(() => expect(f.store.getSync(f.id)?.confirmed).toBe(true));
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it("completes a cancellation received before sending the placement", async () => {
  const f = placementFixture();
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "placed") void f.runs.cancel(f.id);
  });
  f.place();
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.runs.get(f.id)).toMatchObject({
    state: "cancelled",
    cleanup: "done",
    lease: null,
    remote: false,
    stopRequested: "cancel",
  });
  expect(f.store.getSync(f.id)).toBeNull();
});

it("sends remote cancellation only after a durable request, even with a failing observer", async () => {
  const f = fixture();
  expect(() =>
    f.store.tx(() => {
      void f.runs.cancel(f.run.id);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(f.store.getSync(f.run.id)?.cancel).toBe(false);
  expect(f.cancel).not.toHaveBeenCalled();
  f.runs.on("change", ({ event }) => {
    if (event?.kind === "cancel") throw new Error("listener failed");
  });
  await expect(f.runs.cancel(f.run.id)).rejects.toThrow("after-commit callback failed");
  expect(f.store.getSync(f.run.id)?.cancel).toBe(true);
  expect(f.cancel).toHaveBeenCalledOnce();
});

it("keeps missing remote execution unconfirmed and reserved without resubmitting or losing its cleanup subscription", () => {
  const f = fixture();
  f.runs.loseRemote(f.run.id, "worker no longer has the run");
  expect(f.runs.get(f.run.id)).toMatchObject({
    state: "lost",
    cleanup: "failed",
    lease: { state: "active" },
  });
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  expect(f.runs.deleteBlocker(f.runs.get(f.run.id) as Run)).toContain("cleanup");
  const held = f.store.activeRemoteLeases();
  expect(
    remoteAdmission(
      {
        name: "worker",
        online: true,
        resources: f.resources,
        leases: [],
        datasets: [],
        profiles: [],
      },
      held,
    ),
  ).toMatchObject({ leases: [{ runId: f.run.id }] });
  const count = f.runs.events(f.run.id).length;
  f.runs.loseRemote(f.run.id, "worker no longer has the run");
  expect(f.runs.events(f.run.id)).toHaveLength(count);
  expect(formatRun(f.runs.get(f.run.id) as Run)).toContain("cleanup unconfirmed on worker");
});

it.each(["running", "failed"] as const)(
  "removing a worker keeps %s execution's pending cleanup open",
  (state) => {
    const f = fixture();
    f.run.state = state;
    if (state === "failed") {
      f.run.cleanup = "failed";
      f.run.reason = "original command failure";
    }
    f.store.putRun(f.run);
    new NodeRegistry(f.paths.nodes).put({
      name: "worker",
      host: "worker",
    });
    const cluster = new ClusterService({
      store: f.store,
      runs: f.runs,
      datasets: new DatasetRegistry(f.paths.datasets),
      profiles: async () => [],
      files: { nodes: f.paths.nodes, bundles: f.paths.bundles },
    });
    expect(cluster.removeNode("worker")).toBe(true);
    expect(f.store.getSync(f.run.id)?.done).toBe(false);
    expect(f.runs.get(f.run.id)).toMatchObject({
      state: state === "running" ? "lost" : "failed",
      cleanup: "failed",
      lease: { state: "active" },
    });
    if (state === "failed") expect(f.runs.get(f.run.id)?.reason).toBe("original command failure");
  },
);

it("does not release a predicted lease from an ended worker reply whose cleanup is still unconfirmed", () => {
  const f = fixture();
  const reply = { ...f.run, state: "cancelled" as const, cleanup: "failed" as const, lease: null };
  expect(f.runs.applyRemote(f.run.id, reply, [])).toMatchObject({
    cleanup: "failed",
    lease: { state: "active" },
  });
  expect(f.runs.applyRemote(f.run.id, { ...reply, cleanup: "done" }, []).lease?.state).toBe(
    "released",
  );
});

it("accepts cancellation for lost remote execution and resumes cleanup without reviving its outcome", async () => {
  const f = fixture();
  f.runs.loseRemote(f.run.id, "node worker was removed");
  const lost = f.runs.get(f.run.id) as Run;
  expect(await f.runs.cancel(f.run.id)).toMatchObject({
    state: "lost",
    stopRequested: "cancel",
    cleanup: "failed",
  });
  expect(f.store.getSync(f.run.id)?.cancel).toBe(true);
  expect(f.cancel).toHaveBeenCalledOnce();
  expect(f.runs.applyRemote(f.run.id, f.run, [])).toMatchObject({
    state: "lost",
    reason: lost.reason,
    endedAt: lost.endedAt,
    cleanup: "failed",
    stopRequested: "cancel",
    lease: { state: "active" },
  });
  const finished = {
    ...f.run,
    state: "cancelled" as const,
    cleanup: "done" as const,
    lease: {
      ...(f.run.lease as Lease),
      state: "released" as const,
      releasedAt: new Date().toISOString(),
    },
  };
  expect(f.runs.applyRemote(f.run.id, finished, [])).toMatchObject({
    state: "lost",
    reason: lost.reason,
    endedAt: lost.endedAt,
    cleanup: "done",
    lease: { state: "released" },
  });
  expect(f.store.getSync(f.run.id)?.cancel).toBe(false);
});

it("does not accept an explicitly released worker lease until cleanup is confirmed", () => {
  const f = fixture();
  const reply = {
    ...f.run,
    state: "failed" as const,
    cleanup: "failed" as const,
    lease: {
      ...(f.run.lease as Lease),
      state: "released" as const,
      releasedAt: new Date().toISOString(),
    },
  };
  expect(f.runs.applyRemote(f.run.id, reply, []).lease).toMatchObject({
    state: "active",
    releasedAt: null,
  });
  expect(f.runs.applyRemote(f.run.id, { ...reply, cleanup: "done" }, []).lease?.state).toBe(
    "released",
  );
});

it("preserves cancellation over stale worker replies and avoids duplicate cancellation events", async () => {
  const f = fixture();
  await f.runs.cancel(f.run.id);
  await f.runs.cancel(f.run.id);
  expect(f.runs.events(f.run.id).filter((event) => event.kind === "cancel")).toHaveLength(1);
  expect(f.runs.applyRemote(f.run.id, f.run, [])).toMatchObject({
    state: "running",
    stopRequested: "cancel",
  });
  expect(f.store.getSync(f.run.id)?.cancel).toBe(true);
});

it("retains cleanup after a removed worker acknowledges an in-flight dispatch", async () => {
  const f = fixture();
  f.run.state = "starting";
  f.store.putRun(f.run);
  const sync = f.store.getSync(f.run.id);
  if (!sync) throw new Error("missing fixture sync");
  f.store.putSync({ ...sync, confirmed: false });
  let accepted = () => {};
  const gate = new Promise<void>((resolve) => {
    accepted = resolve;
  });
  const dispatch = vi.fn(async () => {
    await gate;
    return { ok: true as const, removed: true };
  });
  f.runs.setRemote({ nodes: () => [], dispatch, cancel: async () => {} });
  const sending = dispatchRemote((f.runs as unknown as { context: RunContext }).context, f.run.id);
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  accepted();
  await sending;
  expect(f.runs.get(f.run.id)).toMatchObject({
    state: "lost",
    cleanup: "failed",
    lease: { state: "active" },
  });
  expect(f.store.getSync(f.run.id)?.done).toBe(false);
  expect(dispatch).toHaveBeenCalledOnce();
});

it("keeps a confirmed cleanup and the mirrored lease consistent even if the worker lease projection lags", () => {
  const f = fixture();
  const run = f.runs.applyRemote(f.run.id, { ...f.run, state: "succeeded", cleanup: "done" }, []);
  expect(run).toMatchObject({ state: "succeeded", cleanup: "done", lease: { state: "released" } });
  expect(run.lease?.releasedAt).toBeTruthy();
});
