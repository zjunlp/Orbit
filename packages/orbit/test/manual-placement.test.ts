// Real scheduler and SQLite. Telemetry, transport and process launch are explicit test doubles.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatRun, formatRuns } from "../src/cli/format.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import type { NodeResources, Run, RunPlacement, RunSpecInput } from "../src/contracts/index.ts";
import type { RemoteNode } from "../src/runs/placement.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

function fixture(node = "primary") {
  const home = mkdtempSync(join(tmpdir(), "orbit-placement-"));
  const paths = orbitPaths({ ORBIT_HOME: home, ORBIT_NODE: node });
  ensureHome(paths);
  const store = new Store(paths.db);
  const resources: NodeResources = {
    node,
    probedAt: new Date().toISOString(),
    gpuError: null,
    devices: [],
    cpu: { count: 16, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: "/", totalGB: 100, freeGB: 50 },
    gpus: ["GPU-a", "GPU-b", "GPU-c"].map((uuid, index) => ({
      index,
      uuid,
      name: "Test GPU",
      memTotalMiB: 24576,
      memUsedMiB: 0,
      externalMemMiB: 0,
      utilPct: 0,
      available: true,
      processes: [],
    })),
  };
  const probe = vi.fn(async () => resources);
  const runs = new RunService({ store, paths, probe, queueGraceMs: 0 });
  const launch = vi
    .spyOn(runs as unknown as { launch(id: string): Promise<void> }, "launch")
    .mockResolvedValue();
  cleanup.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { runs, store, resources, probe, launch };
}

const spec = (resources: RunSpecInput["resources"] = { gpus: 1 }): RunSpecInput => ({
  manual: true,
  image: "test",
  command: ["true"],
  resources,
});
const target = (node = "primary", gpuIds?: string[]): RunPlacement => ({
  mode: "target",
  node,
  gpuIds,
});
const remoteNode = (resources: NodeResources) => ({
  name: "worker",
  online: true,
  resources,
  leases: [],
  datasets: [],
  profiles: [],
});

it("holds even a mature manual run outside admission and queue protection", async () => {
  const { runs, launch } = fixture();
  const first = await runs.submit({ ...spec({ gpus: 1, gpuIds: ["GPU-a"] }), manual: false });
  await runs.tick();
  const held = await runs.submit(spec({ gpus: 3 }));
  const backfill = await runs.submit({ ...spec({ gpus: 1, gpuIds: ["GPU-c"] }), manual: false });
  await runs.tick();
  expect(
    runs
      .ledger()
      .leases.map((l) => l.runId)
      .sort(),
  ).toEqual([first.id, backfill.id].sort());
  expect(runs.get(held.id)).toMatchObject({
    state: "queued",
    lease: null,
    placement: { mode: "manual" },
    reason: "waiting for manual placement",
  });
  expect(runs.get(held.id)?.queue).toBeUndefined();
  expect(launch).toHaveBeenCalledTimes(2);
});

it.each(["primary", "worker"])(
  "previews the protected GPU set ahead of a manual run on %s without loading the queue per card",
  async (node) => {
    const { runs, resources, store } = fixture();
    const worker = remoteNode(resources);
    runs.setRemote({
      nodes: () => [worker],
      dispatch: async () => ({ ok: true }),
      cancel: async () => {},
    });
    const holder = await runs.submit(spec());
    await runs.place(holder.id, target(node, ["GPU-a"]));
    await runs.tick();
    const pair = await runs.submit({ ...spec({ gpus: 2 }), priority: 1 });
    await runs.place(pair.id, target(node, ["GPU-a", "GPU-b"]));
    await runs.tick();
    expect(runs.get(pair.id)?.queue?.protectedOn).toBe(node);
    const held = await runs.submit(spec());
    const urgent = await runs.submit({ ...spec(), priority: 2 });
    await runs.tick();
    const queue = vi.spyOn(store, "queuedRuns");
    const choice = target(node, ["GPU-b"]);
    expect(await runs.previewPlacement(held.id, choice)).toMatchObject({
      status: "wait",
      reason: expect.stringContaining(pair.id),
    });
    expect((await runs.previewPlacement(held.id, target(node, ["GPU-c"]))).status).toBe("ready");
    expect((await runs.previewPlacement(urgent.id, choice)).status).toBe("ready");
    expect(queue).not.toHaveBeenCalled();
    await runs.place(held.id, choice);
    await runs.tick();
    expect(runs.get(held.id)?.queue?.blockedBy).toEqual([{ node, runId: pair.id }]);
    await runs.place(pair.id, { mode: "manual" });
    await runs.tick();
    expect(runs.get(held.id)).toMatchObject({
      state: "starting",
      lease: { node, gpuIds: ["GPU-b"] },
    });
  },
);

it("previews without changes, rejects conflicting pins, and queues an exact busy target until returned to auto", async () => {
  const { runs, resources, launch } = fixture();
  const card = resources.gpus[1];
  if (!card) throw new Error("missing card");
  card.available = false;
  card.memUsedMiB = card.externalMemMiB = 16000;
  const input = { requestId: randomUUID(), spec: spec({ gpus: 1, gpuIds: ["1", "GPU-c"] }) };
  const run = await runs.submit(input);
  for (const ids of [["GPU-a"], ["GPU-x"], ["1"], ["GPU-b", "GPU-c"]]) {
    const choice = target("primary", ids);
    expect((await runs.previewPlacement(run.id, choice)).status).toBe("blocked");
    await expect(runs.place(run.id, choice)).rejects.toThrow();
  }
  const choice = target("primary", ["GPU-b"]);
  expect((await runs.previewPlacement(run.id, choice)).status).toBe("wait");
  expect(runs.get(run.id)?.placement).toEqual({ mode: "manual" });
  const assigned = await runs.place(run.id, choice);
  expect(formatRun(assigned)).toContain("primary · GPU-b");
  expect(formatRuns([assigned])).toContain("primary");
  await runs.tick();
  expect(runs.get(run.id)).toMatchObject({ placement: choice, state: "queued", lease: null });
  expect((await runs.submit(input)).id).toBe(run.id);
  expect(launch).not.toHaveBeenCalled();
  await runs.place(run.id, { mode: "auto" });
  await runs.tick();
  expect(runs.get(run.id)).toMatchObject({
    state: "starting",
    placement: { mode: "auto" },
    lease: { gpuIds: ["GPU-c"] },
    spec: { resources: { gpuIds: ["1", "GPU-c"] } },
    submission: run.submission,
  });
  await expect(runs.place(run.id, { mode: "manual" })).rejects.toThrow(/undispatched/);
  expect(launch).toHaveBeenCalledExactlyOnceWith(run.id);
});

it("honors a worker pin and preserves the exact multi-GPU assignment through worker admission", async () => {
  const { runs, launch } = fixture();
  const worker = fixture("worker-internal");
  const node: RemoteNode = { ...remoteNode(worker.resources), online: false };
  const dispatch = vi.fn(async (run: Run) => {
    await worker.runs.submitRemote({
      id: run.id,
      spec: run.spec,
      origin: runs.nodeName,
      code: null,
      workspace: null,
      dockerfile: null,
      agentBundle: null,
    });
    return { ok: true as const };
  });
  runs.setRemote({ nodes: () => [node], dispatch, cancel: async () => {} });
  const pinned = await runs.submit(spec({ node: "primary", gpus: 2 }));
  const job = await runs.submit(spec({ gpus: 2 }));
  const choice = target("worker", ["GPU-b", "GPU-c"]);
  await expect(runs.place(job.id, choice)).rejects.toThrow(/not available/);
  node.online = true;
  await expect(runs.place(pinned.id, choice)).rejects.toThrow(/pinned/);
  await expect(runs.place(job.id, target("worker", ["GPU-b", "GPU-b"]))).rejects.toThrow(
    /distinct/,
  );
  expect((await runs.previewPlacement(job.id, choice)).status).toBe("ready");
  await runs.place(job.id, choice);
  await runs.tick();
  await worker.runs.tick();
  expect(launch).not.toHaveBeenCalled();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(runs.get(job.id)).toMatchObject({ remote: true, node: "worker", placement: choice });
  expect(runs.get(job.id)?.spec.resources.node).toBeUndefined();
  const received = worker.runs.get(job.id);
  if (!received) throw new Error("worker did not receive the placed run");
  expect(received.spec.manual).toBeUndefined();
  expect(received.lease?.gpuIds.sort()).toEqual(["GPU-b", "GPU-c"]);
  expect(received.lease?.node).toBe("worker-internal");
  expect(runs.applyRemote(job.id, received, []).lease?.node).toBe("worker");
  expect(worker.launch).toHaveBeenCalledExactlyOnceWith(job.id);
  await expect(worker.runs.place(job.id, { mode: "auto" })).rejects.toThrow(/undispatched/);
});

it("rechecks queue state after asynchronous admission and discards obsolete placements", async () => {
  const { runs, probe, resources, launch } = fixture();
  const job = await runs.submit(spec());
  const gate = Promise.withResolvers<NodeResources>();
  probe.mockImplementationOnce(() => gate.promise);
  const incoming = runs.place(job.id, target());
  await runs.cancel(job.id);
  gate.resolve(resources);
  await expect(incoming).rejects.toThrow(/undispatched/);
  expect(runs.get(job.id)?.state).toBe("cancelled");
  const next = await runs.submit(spec());
  await runs.tick();
  const scheduling = Promise.withResolvers<NodeResources>();
  probe.mockImplementationOnce(() => scheduling.promise);
  await runs.place(next.id, { mode: "auto" });
  await runs.place(next.id, { mode: "manual" });
  scheduling.resolve(resources);
  await runs.tick();
  expect(runs.get(next.id)).toMatchObject({
    state: "queued",
    lease: null,
    placement: { mode: "manual" },
  });
  expect(launch).not.toHaveBeenCalled();
});

it("discards a preview that finished after a competing placement", async () => {
  const { runs, resources } = fixture();
  const card = resources.gpus[1];
  if (!card) throw new Error("missing card");
  card.available = false;
  card.memUsedMiB = card.externalMemMiB = 16000;
  const job = await runs.submit(spec());
  const gate = Promise.withResolvers<NodeResources>();
  vi.spyOn(runs, "resources").mockImplementationOnce(() => gate.promise);
  const preview = runs.previewPlacement(job.id, target("primary", ["GPU-a"]));
  const choice = target("primary", ["GPU-b"]);
  await runs.place(job.id, choice);
  await runs.tick();
  gate.resolve(resources);
  expect(await preview).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("placement changed"),
  });
  expect(runs.get(job.id)).toMatchObject({ state: "queued", placement: choice });
});

it("explains only the selected worker's wait and resumes there after it returns", async () => {
  const { runs, resources, launch } = fixture();
  const worker = remoteNode(structuredClone(resources));
  const card = worker.resources.gpus[0];
  if (!card) throw new Error("missing card");
  card.available = false;
  card.memUsedMiB = card.externalMemMiB = 16000;
  const other = { ...worker, name: "other", resources };
  let nodes = [worker, other];
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({ nodes: () => nodes, dispatch, cancel: async () => {} });
  const job = await runs.submit(spec());
  const choice = target("worker", ["GPU-a"]);
  expect((await runs.previewPlacement(job.id, choice)).status).toBe("wait");
  await runs.place(job.id, choice);
  await runs.tick();
  expect(runs.get(job.id)?.reason).toMatch(/^worker:/);
  worker.online = false;
  await runs.tick();
  expect(runs.get(job.id)?.reason).toBe("worker: offline");
  nodes = [other];
  await runs.tick();
  expect(runs.get(job.id)?.reason).toBe("worker: not available for execution");
  expect(launch).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  nodes = [other, { ...worker, online: true, resources }];
  await runs.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(runs.get(job.id)).toMatchObject({
    state: "starting",
    node: "worker",
    lease: { gpuIds: ["GPU-a"] },
  });
});

it("previews a temporary worker refusal only on the affected worker", async () => {
  const { runs, resources } = fixture();
  const dispatch = vi.fn(async () => ({
    ok: false as const,
    kind: "rejected" as const,
    message: "worker declined",
  }));
  runs.setRemote({ nodes: () => [remoteNode(resources)], dispatch, cancel: async () => {} });
  const job = await runs.submit(spec());
  const choice = target("worker");
  await runs.place(job.id, choice);
  await runs.tick();
  expect(await runs.previewPlacement(job.id, choice)).toMatchObject({
    status: "wait",
    reason: expect.stringContaining("refused: worker declined"),
  });
  expect((await runs.previewPlacement(job.id, target())).status).toBe("ready");
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("uses capped benchmark reservations only for local placement and keeps execution limits", async () => {
  vi.stubEnv("ORBIT_BENCH_RESERVATION_CPUS", "1");
  vi.stubEnv("ORBIT_BENCH_RESERVATION_MEM_GB", "4");
  try {
    const { runs, resources } = fixture();
    resources.memory.availableGB = 10;
    const dispatch = vi.fn(async () => ({ ok: true as const }));
    runs.setRemote({ nodes: () => [remoteNode(resources)], dispatch, cancel: async () => {} });
    const request = { cpus: 2, memGB: 16 };
    const job = await runs.submit({ ...spec(request), tags: { bench: "demo", job: "sample" } });
    expect(await runs.previewPlacement(job.id, target("worker"))).toMatchObject({
      status: "wait",
      reason: expect.stringContaining("waiting for memory"),
    });
    await runs.place(job.id, target("worker"));
    await runs.tick();
    expect(dispatch).not.toHaveBeenCalled();
    expect(runs.get(job.id)?.state).toBe("queued");
    expect((await runs.previewPlacement(job.id, target())).status).toBe("ready");
    await runs.place(job.id, target());
    await runs.tick();
    expect(runs.get(job.id)).toMatchObject({
      state: "starting",
      lease: { node: "primary", cpus: 1, memGB: 4 },
      spec: { resources: request },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
