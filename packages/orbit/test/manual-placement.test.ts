// Real scheduler and SQLite. Telemetry, transport and process launch are explicit test doubles.
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { formatRun, formatRuns } from "../src/cli/format.ts";
import { createWorkerApp, nodeInfo } from "../src/cluster/worker.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  CLUSTER_PREFIX,
  type NodeResources,
  type Run,
  type RunPlacement,
  type RunSpecInput,
} from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import type { RemoteNode } from "../src/runs/placement.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";
import { packBundle, receiveBundle, treeHash } from "../src/workspace/bundle.ts";
import { DatasetRegistry } from "../src/workspace/datasets.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
  const datasets = new DatasetRegistry(paths.datasets);
  const runs = new RunService({ store, paths, probe, datasets, queueGraceMs: 0 });
  const launch = vi
    .spyOn(runs as unknown as { launch(id: string): Promise<void> }, "launch")
    .mockResolvedValue();
  cleanup.push(async () => {
    await runs.stop();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { runs, store, resources, probe, launch, datasets, home };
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
  expect((await runs.ledger()).leases.map((l) => l.runId).sort()).toEqual(
    [first.id, backfill.id].sort(),
  );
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

it("prepares output only for admitted Runs and never follows a redirected output directory", async () => {
  const { runs, launch, home } = fixture();
  const blocked = await runs.submit(spec());
  const ready = await runs.submit(spec());
  const dirs = runs.dirs(blocked.id);
  expect(readdirSync(dirs.root)).toEqual(["log.txt"]);
  const outside = join(home, "unrelated");
  mkdirSync(outside);
  symlinkSync(outside, dirs.orbit);
  await runs.place(blocked.id, target());
  await runs.place(ready.id, target());
  await runs.tick();
  expect(runs.get(blocked.id)).toMatchObject({
    state: "queued",
    lease: null,
    reason: expect.stringMatching(/Run output/),
  });
  expect(readdirSync(outside)).toEqual([]);
  expect(launch).toHaveBeenCalledExactlyOnceWith(ready.id);
  expect(readFileSync(runs.dirs(ready.id).metrics, "utf8")).toBe("");
  expect(readdirSync(runs.dirs(ready.id).output)).toEqual([]);
  renameSync(dirs.orbit, join(home, "old-link"));
  await runs.tick();
  expect(launch).toHaveBeenCalledWith(blocked.id);
  expect(readdirSync(dirs.output)).toEqual([]);
});

it("rolls back acceptance if staging is replaced and leaves both directories alone", async () => {
  const { runs, store, home } = fixture();
  const original = join(home, "reserved");
  let replacement = "";
  await expect(
    runs.submit(spec(), {
      onAccepted(run) {
        replacement = runs.dirs(run.id).root;
        renameSync(replacement, original);
        mkdirSync(replacement);
        writeFileSync(join(replacement, "log.txt"), "unrelated");
      },
    }),
  ).rejects.toThrow("Run directory changed during submission");
  expect(store.listRuns()).toEqual([]);
  expect(readFileSync(join(replacement, "log.txt"), "utf8")).toBe("unrelated");
  expect(readdirSync(original)).toEqual(["log.txt"]);
});

it("waits for the reserved log even if the Run directory is still in place", async () => {
  const { runs, home, launch } = fixture();
  const held = await runs.submit(spec());
  const dirs = runs.dirs(held.id);
  const original = join(home, "log");
  renameSync(dirs.log, original);
  await runs.place(held.id, target());
  await runs.tick();
  expect(readdirSync(dirs.root)).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  writeFileSync(dirs.log, "unrelated");
  await runs.tick();
  expect(runs.get(held.id)).toMatchObject({
    state: "queued",
    reason: expect.stringMatching(/original Run directory/),
    lease: null,
  });
  expect(launch).not.toHaveBeenCalled();
  expect(readdirSync(dirs.root)).toEqual(["log.txt"]);
  expect(readFileSync(dirs.log, "utf8")).toBe("unrelated");
  renameSync(dirs.log, join(home, "replacement-log"));
  renameSync(original, dirs.log);
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(held.id);
});

it("waits for the original Run directory even if a replacement has a log", async () => {
  const { runs, home, launch } = fixture();
  const held = await runs.submit(spec());
  const dirs = runs.dirs(held.id);
  const original = join(home, "reserved");
  renameSync(dirs.root, original);
  mkdirSync(dirs.root);
  writeFileSync(dirs.log, "");
  await runs.place(held.id, target());
  await runs.tick();
  expect(readdirSync(dirs.root)).toEqual(["log.txt"]);
  expect(launch).not.toHaveBeenCalled();
  expect(runs.get(held.id)).toMatchObject({ state: "queued", lease: null });
  renameSync(dirs.root, join(home, "unrelated"));
  renameSync(original, dirs.root);
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(held.id);
});

it("reports a failed local image lookup separately from a known cache miss", async () => {
  const { runs } = fixture();
  vi.spyOn(docker, "dockerHostInfo").mockResolvedValue({
    root: null,
    permissions: { name: "docker permissions", ok: true, warn: false, detail: "fixture" },
  });
  const lookup = vi.spyOn(docker, "imageExists").mockRejectedValue(new Error("private endpoint"));
  const input = { ...spec(), manual: false };
  const check = await runs.check(input);
  expect(check.ok).toBe(false);
  expect(check.checks.find((c) => c.name === "image")).toMatchObject({
    ok: false,
    warn: false,
    detail: "Cannot inspect the local Docker image. Check Docker and retry.",
  });
  const manual = await runs.check(spec());
  expect(manual.checks.find((c) => c.name === "image")).toMatchObject({ ok: true, warn: true });
  lookup.mockResolvedValue(false);
  const missing = await runs.check(input);
  expect(missing.checks.find((c) => c.name === "image")).toMatchObject({
    ok: true,
    warn: true,
    detail: expect.stringContaining("pulled at start"),
  });
});

it("places mounts only on nodes where a registered dataset still exists", async () => {
  const primary = fixture();
  const worker = fixture("worker");
  for (const f of [primary, worker]) {
    const path = join(f.home, "registered-input");
    mkdirSync(path);
    f.datasets.put({ name: "data", path });
  }
  const info = () =>
    nodeInfo({ runs: worker.runs, datasets: worker.datasets, profiles: async () => [] });
  const available = await info();
  expect(available.datasets).toEqual(["data"]);
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  primary.runs.setRemote({
    nodes: () => [{ ...available, online: true }],
    dispatch,
    cancel: async () => {},
  });
  renameSync(join(primary.home, "registered-input"), join(primary.home, "moved"));
  const input: RunSpecInput = {
    ...spec(),
    manual: false,
    mounts: [{ dataset: "data", target: "/input", mode: "ro" }],
  };
  const image = vi.spyOn(docker, "imageExists").mockRejectedValue(new Error("no local Docker"));
  const check = await primary.runs.check({ ...input, resources: { node: "worker" } });
  expect(check.ok).toBe(true);
  expect(image).not.toHaveBeenCalled();
  expect(check.checks.find((c) => c.name === "image")?.detail).toContain("selected node");
  expect(check.checks.find((c) => c.name === "mount /input")?.detail).toBe(
    "dataset data (ro) on worker",
  );
  const run = await primary.runs.submit(input);
  await primary.runs.tick();
  expect(primary.runs.get(run.id)).toMatchObject({ node: "worker", remote: true });
  expect(primary.launch).not.toHaveBeenCalled();

  renameSync(join(worker.home, "registered-input"), join(worker.home, "moved"));
  expect((await info()).datasets).toEqual([]);
  expect(worker.datasets.get("data")).not.toBeNull();
  await expect(
    worker.runs.submitRemote({
      id: run.id,
      origin: primary.runs.nodeName,
      spec: run.spec,
      code: null,
      workspace: null,
      dockerfile: null,
      agentBundle: null,
    }),
  ).rejects.toThrow(/dataset data.*missing/);
  expect(worker.runs.get(run.id)).toBeNull();
  renameSync(join(worker.home, "moved"), join(worker.home, "registered-input"));
  expect((await info()).datasets).toEqual(["data"]);
});

it("cancels an idle upload and releases extraction staging when the worker request aborts", async () => {
  const worker = fixture("worker");
  const bundles = orbitPaths({ ORBIT_HOME: worker.home }).bundles;
  const app = createWorkerApp({
    ...worker,
    bundles,
    token: () => "fixture",
    profiles: async () => [],
  });
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>(
    { pull: () => ready.resolve(), cancel },
    { highWaterMark: 0 },
  );
  const request = app.request(`${CLUSTER_PREFIX}/bundles/${"a".repeat(64)}`, {
    method: "PUT",
    headers: { authorization: "Bearer fixture" },
    body,
    signal: controller.signal,
    ...{ duplex: "half" },
  });
  await ready.promise;
  controller.abort();
  expect((await request).status).toBe(400);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(readdirSync(bundles)).toEqual([]);
});

it("refuses redirected bundle paths and checks cached code before recording a worker run", async () => {
  const primary = fixture();
  const worker = fixture("worker");
  const run = await primary.runs.submit(spec());
  const bundles = orbitPaths({ ORBIT_HOME: worker.home }).bundles;
  const source = join(primary.home, "code");
  mkdirSync(source);
  writeFileSync(join(source, "main.py"), "pass");
  const hash = await treeHash(source);
  const dest = await receiveBundle(bundles, hash, packBundle(source));
  const app = createWorkerApp({
    ...worker,
    bundles,
    token: () => "fixture",
    profiles: async () => [],
  });
  const url = `${CLUSTER_PREFIX}/bundles/${hash}`;
  const headers = { authorization: "Bearer fixture" };
  const head = () => app.request(url, { method: "HEAD", headers });
  expect((await head()).status).toBe(200);
  renameSync(dest, join(worker.home, "saved"));
  expect((await head()).status).toBe(404);
  symlinkSync(source, dest);
  expect((await head()).status).toBe(400);
  const rejected = await app.request(url, { method: "PUT", headers, body: "unused" });
  expect(rejected.status).toBe(400);
  expect(await rejected.text()).toContain("real bundle directory");
  const incoming = {
    id: run.id,
    origin: primary.runs.nodeName,
    spec: run.spec,
    code: null,
    workspace: hash,
    dockerfile: null,
    agentBundle: null,
  };
  await expect(worker.runs.submitRemote(incoming)).rejects.toThrow(/real bundle directory/);
  renameSync(dest, join(worker.home, "redirect"));
  mkdirSync(dest);
  writeFileSync(join(dest, "main.py"), "changed");
  await expect(worker.runs.submitRemote(incoming)).rejects.toThrow(/cached code bundle .* changed/);
  expect(worker.store.listRuns()).toEqual([]);
  expect(readFileSync(join(dest, "main.py"), "utf8")).toBe("changed");
  renameSync(dest, join(worker.home, "changed"));
  renameSync(join(worker.home, "saved"), dest);
  expect((await worker.runs.submitRemote(incoming)).id).toBe(run.id);
  expect(readFileSync(join(worker.runs.dirs(run.id).workspace, "main.py"), "utf8")).toBe("pass");
});

it("a worker cannot replace an existing directory or reassign a primary's Run ID", async () => {
  const primary = fixture();
  const worker = fixture("worker");
  const run = await primary.runs.submit(spec());
  const incoming = {
    id: run.id,
    origin: primary.runs.nodeName,
    spec: run.spec,
    code: null,
    workspace: null,
    dockerfile: null,
    agentBundle: null,
  };
  const dirs = worker.runs.dirs(run.id);
  mkdirSync(dirs.root, { recursive: true, mode: 0o700 });
  writeFileSync(dirs.log, "retained");
  await expect(worker.runs.submitRemote(incoming)).rejects.toThrow(/already exists/);
  expect(readFileSync(dirs.log, "utf8")).toBe("retained");
  expect(worker.store.listRuns()).toEqual([]);
  renameSync(dirs.root, join(worker.home, "archived"));
  expect((await worker.runs.submitRemote(incoming)).id).toBe(run.id);
  writeFileSync(dirs.log, "worker log");
  expect((await worker.runs.submitRemote(incoming)).id).toBe(run.id);
  expect(readFileSync(dirs.log, "utf8")).toBe("worker log");
  expect(worker.store.events(run.id).filter((e) => e.kind === "submitted")).toHaveLength(1);
});

it("rejects static-split worker placement on both sides for hinted runs only", async () => {
  const { runs } = fixture();
  vi.stubEnv("ORBIT_SCHEDULING_POLICY", "static-split");
  vi.stubEnv("ORBIT_STATIC_CHAINS", "one,two");
  const worker = fixture("worker");
  const node = remoteNode(await worker.runs.resources());
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({ nodes: () => [node], dispatch, cancel: async () => {} });
  const workload = { chain: "experiment", batch: "initial" };
  await expect(runs.submit({ ...spec({ node: node.name }), workload })).rejects.toThrow(
    /static-split/,
  );
  const run = await runs.submit({ ...spec(), workload });
  await expect(runs.place(run.id, target(node.name))).rejects.toThrow(/static-split/);
  const incoming = {
    id: run.id,
    origin: runs.nodeName,
    spec: run.spec,
    code: null,
    workspace: null,
    dockerfile: null,
    agentBundle: null,
  };
  await expect(worker.runs.submitRemote(incoming)).rejects.toThrow(/static-split/);
  expect(worker.runs.get(run.id)).toBeNull();
  expect(dispatch).not.toHaveBeenCalled();
  const ordinary = await runs.submit(spec({ node: node.name }));
  await worker.runs.submitRemote({ ...incoming, id: ordinary.id, spec: ordinary.spec });
  await worker.runs.tick();
  expect(worker.launch).toHaveBeenCalledExactlyOnceWith(ordinary.id);
});

it("keeps after.copy on the submitting node even when only the worker is free", async () => {
  const { runs, launch, resources } = fixture();
  const worker = fixture("worker");
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({ nodes: () => [remoteNode(worker.resources)], dispatch, cancel: async () => {} });
  resources.memory.availableGB = 0;
  const phase = { command: ["true"], timeoutMin: 1 };
  const after = { ...phase, copy: [{ source: "/primary/input", target: "/input" }] };
  const local = await runs.submit({ ...spec(), after });
  const choice = target("worker");
  expect(await runs.previewPlacement(local.id, choice)).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("after.copy"),
  });
  await expect(runs.place(local.id, choice)).rejects.toThrow(/after\.copy/);
  await expect(runs.submit({ ...spec({ node: "worker" }), after })).rejects.toThrow(/after\.copy/);
  await expect(
    worker.runs.submitRemote({
      id: local.id,
      origin: runs.nodeName,
      spec: local.spec,
      code: null,
      workspace: null,
      dockerfile: null,
      agentBundle: null,
    }),
  ).rejects.toThrow(/after\.copy/);
  expect(worker.runs.get(local.id)).toBeNull();

  await runs.place(local.id, { mode: "auto" });
  await runs.tick();
  expect(runs.get(local.id)).toMatchObject({ state: "queued", remote: false, lease: null });
  expect(dispatch).not.toHaveBeenCalled();
  const portable = await runs.submit({ ...spec(), manual: false, after: phase });
  await runs.tick();
  expect(runs.get(portable.id)).toMatchObject({ remote: true, node: "worker" });
  resources.memory.availableGB = 60;
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(local.id);
  expect(dispatch).toHaveBeenCalledOnce();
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
  // Dispatch to a worker is asynchronous; the pass does not wait for it.
  await vi.waitFor(() => expect(worker.runs.get(job.id)).not.toBeNull());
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

it("uses benchmark reservations locally but previews and dispatches full limits on a worker", async () => {
  vi.stubEnv("ORBIT_BENCH_RESERVATION_CPUS", "2");
  vi.stubEnv("ORBIT_BENCH_RESERVATION_MEM_GB", "4");
  const { runs, resources, launch } = fixture();
  resources.cpu.busy = 15;
  resources.memory.availableGB = 4;
  const worker = remoteNode(structuredClone(resources));
  const dispatch = vi.fn(async (_run: Run) => ({ ok: true as const }));
  runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => {} });

  const limits = { cpus: 8, memGB: 16, gpus: 0 };
  const input = { ...spec(limits), tags: { bench: "fixture", job: "job", phase: "solve" } };
  const local = await runs.submit(input);
  const remote = await runs.submit(input);
  const there = target("worker");
  expect((await runs.previewPlacement(local.id, target())).status).toBe("ready");
  expect(await runs.previewPlacement(remote.id, there)).toMatchObject({
    status: "wait",
    reason: expect.stringContaining("waiting for CPUs"),
  });
  await runs.place(remote.id, there);
  await runs.place(local.id, target());
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(local.id);
  expect(runs.get(local.id)).toMatchObject({
    spec: { resources: limits },
    lease: { cpus: 2, memGB: 4, roles: [{ role: "main", cpus: 2, memGB: 4 }] },
  });
  expect(runs.get(remote.id)?.reason).toContain("waiting for CPUs");

  worker.resources.cpu.busy = 0;
  expect((await runs.previewPlacement(remote.id, there)).reason).toContain("waiting for memory");
  await runs.tick();
  expect(runs.get(remote.id)?.reason).toContain("waiting for memory");
  expect(dispatch).not.toHaveBeenCalled();
  worker.resources.memory.availableGB = limits.memGB;
  expect((await runs.previewPlacement(remote.id, there)).status).toBe("ready");
  await runs.tick();
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
    id: remote.id,
    spec: { resources: { ...limits, node: "worker" } },
    lease: { cpus: 8, memGB: 16, roles: [{ role: "main", cpus: 8, memGB: 16 }] },
  });
});

it("rebuilds local queue protection in a placement preview using the benchmark reservation", async () => {
  vi.stubEnv("ORBIT_BENCH_RESERVATION_CPUS", "2");
  vi.stubEnv("ORBIT_BENCH_RESERVATION_MEM_GB", "4");
  const { runs, resources } = fixture();
  // Four cores are leasable. Only the capped request can fit once the holder finishes.
  resources.cpu.busy = 13;
  await runs.submit({ ...spec({ cpus: 3, memGB: 1 }), manual: false });
  await runs.tick();
  const owner = await runs.submit({
    ...spec({ cpus: 8, memGB: 16 }),
    tags: { bench: "fixture", job: "job" },
    priority: 1,
  });
  await runs.place(owner.id, target());
  await runs.tick();
  expect(runs.get(owner.id)?.queue?.protectedOn).toBe("primary");

  const smaller = await runs.submit(spec({ cpus: 1, memGB: 1 }));
  expect(await runs.previewPlacement(smaller.id, target())).toMatchObject({
    status: "wait",
    reason: expect.stringContaining(owner.id),
  });
  await runs.place(smaller.id, target());
  await runs.tick();
  expect(runs.get(smaller.id)?.queue?.blockedBy).toEqual([{ node: "primary", runId: owner.id }]);
});

it("previews and admits inference-free scoring only on the certifying node", async () => {
  vi.stubEnv("ORBIT_ADAPTIVE_CONCURRENCY", "4");
  vi.stubEnv("ORBIT_ADAPTIVE_INITIAL", "3");
  vi.stubEnv("ORBIT_ADAPTIVE_INFERENCE_INITIAL", "1");
  const { runs, launch } = fixture();
  const request = spec({ cpus: 1, memGB: 1, gpus: 0 });
  await runs.submit({ ...request, manual: false });
  await runs.tick();
  const worker = remoteNode(await runs.resources());
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({ nodes: () => [worker], dispatch, cancel: async () => {} });
  const verify = { ...request, tags: { bench: "swebench-verified", job: "job", phase: "verify" } };
  const ordinary = await runs.submit(verify);
  const trusted = await runs.submit(verify, { onAccepted: () => undefined, inferenceFree: true });
  const wait = { status: "wait", reason: expect.stringContaining("inference concurrency") };
  expect(await runs.previewPlacement(ordinary.id, target())).toMatchObject(wait);
  expect(await runs.previewPlacement(trusted.id, target("worker"))).toMatchObject(wait);
  await runs.place(ordinary.id, target());
  await runs.place(trusted.id, target("worker"));
  await runs.tick();
  for (const run of [ordinary, trusted]) {
    expect(runs.get(run.id)).toMatchObject({ state: "queued", lease: null, reason: wait.reason });
  }
  expect(dispatch).not.toHaveBeenCalled();
  expect((await runs.previewPlacement(trusted.id, target())).status).toBe("ready");
  await runs.place(trusted.id, target());
  await runs.tick();
  expect(launch).toHaveBeenCalledWith(trusted.id);
  expect(runs.get(ordinary.id)?.state).toBe("queued");
  expect((await runs.resources()).admission).toMatchObject({
    activeDockerRuns: 2,
    activeInferenceRuns: 1,
  });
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
  const { runs, resources, store, home } = fixture();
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
  expect(runs.get(job.id)).toMatchObject({
    state: "queued",
    remote: false,
    node: "primary",
    placement: { mode: "target", node: "worker" },
    lease: null,
  });
  expect(store.getSync(job.id)).toBeNull();
  expect(runs.events(job.id).filter((e) => e.kind === "requeued")).toHaveLength(1);
  expect(await runs.previewPlacement(job.id, choice)).toMatchObject({
    status: "wait",
    reason: expect.stringContaining("refused: worker declined"),
  });
  expect((await runs.previewPlacement(job.id, target())).status).toBe("ready");
  expect(dispatch).toHaveBeenCalledTimes(1);
  const dirs = runs.dirs(job.id);
  expect(readFileSync(dirs.metrics, "utf8")).toBe("");
  writeFileSync(dirs.metrics, '{"step":1,"loss":42}\n');
  writeFileSync(join(dirs.output, "evidence"), "retained");
  const original = join(home, "before-refusal");
  renameSync(dirs.root, original);
  mkdirSync(dirs.root);
  writeFileSync(dirs.log, "");
  await runs.place(job.id, target());
  await runs.tick();
  expect(runs.get(job.id)).toMatchObject({ state: "queued", lease: null });
  expect(readdirSync(dirs.root)).toEqual(["log.txt"]);
  renameSync(dirs.root, join(home, "replacement"));
  renameSync(original, dirs.root);
  const log = join(home, "reserved-log");
  renameSync(dirs.log, log);
  writeFileSync(dirs.log, "");
  await runs.tick();
  expect(runs.get(job.id)).toMatchObject({ state: "queued", lease: null });
  renameSync(dirs.log, join(home, "new-log"));
  renameSync(log, dirs.log);
  await runs.tick();
  expect(runs.get(job.id)).toMatchObject({ state: "starting", remote: false });
  expect(readFileSync(dirs.metrics, "utf8")).toBe('{"step":1,"loss":42}\n');
  expect(readFileSync(join(dirs.output, "evidence"), "utf8")).toBe("retained");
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
