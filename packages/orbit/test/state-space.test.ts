// Real RunService, scheduler and SQLite. Space, host tools, remote dispatch and launch are doubles.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  type StatsFs,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { bindDataDirectory, bindStateHome, ensureHome, orbitPaths } from "../src/config/paths.ts";
import { AdapterTasksResponse, NodeResources, RemoteSubmit } from "../src/contracts/index.ts";
import { runDoctor, storageStatus } from "../src/daemon/doctor.ts";
import { inspectCandidate } from "../src/lib/candidate.ts";
import { hostProtection, MIN_FREE_DISK_GB } from "../src/resources/allocate.ts";
import { stateDiskCheck } from "../src/resources/disk.ts";
import { probeNode } from "../src/resources/probe.ts";
import { RunService } from "../src/runs/service.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

const statfs = vi.hoisted(() => vi.fn<(path: string) => Promise<StatsFs>>());
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  statfs,
}));
vi.mock("../src/lib/exec.ts", () => ({
  exec: async () => ({ code: 0, stdout: "fixture", stderr: "" }),
}));

const spec = { image: "fixture", command: ["true"], resources: { cpus: 1, memGB: 1 } };
const remote = RemoteSubmit.parse({
  id: "worker-run",
  origin: "primary",
  spec,
  code: null,
  workspace: null,
  dockerfile: null,
  agentBundle: null,
});

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  statfs.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "orbit-state-space-"));
  const selected = orbitPaths({
    ORBIT_HOME: join(root, "state"),
    ORBIT_DATA: join(root, "output"),
    ORBIT_NODE: "fixture",
  });
  ensureHome(selected);
  const paths = bindDataDirectory(selected);
  const state: StatsFs = {
    type: 0,
    bsize: 8192,
    frsize: 4096,
    blocks: 2 ** 28,
    bfree: 2 ** 27,
    bavail: 256 * 256,
    files: 100,
    ffree: 80,
  };
  statfs.mockImplementation(async (dir) =>
    dir === paths.home ? state : { ...state, bavail: state.bfree },
  );
  const store = new Store(paths.db);
  const resources = NodeResources.parse({
    node: "fixture",
    probedAt: new Date().toISOString(),
    gpus: [],
    gpuError: null,
    cpu: { count: 8, busy: 0, load1: 0 },
    memory: { totalGB: 64, availableGB: 60 },
    disk: { path: paths.data, totalGB: 1000, freeGB: 500 },
  });
  const probe = vi.fn(async () => resources);
  const runs = new RunService({ store, paths, probe });
  const launch = vi
    .spyOn(runs as unknown as { launch(id: string): Promise<void> }, "launch")
    .mockResolvedValue();
  cleanup.push(async () => {
    await runs.stop();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { paths, state, store, runs, resources, probe, launch };
}

it.each([
  [-1024, 4.9, false],
  [-1, 4.9, false],
  [0, 5, true],
  [1, 5, true],
] as const)(
  "matches the local start threshold at a data disk offset of %i blocks",
  async (offset, freeGB, ready) => {
    const { paths, state } = fixture();
    const data = { ...state, bavail: (MIN_FREE_DISK_GB * 1024 ** 3) / 4096 + offset };
    statfs.mockImplementation(async (dir) => (dir === paths.home ? state : data));
    const doctor = await runDoctor(paths);
    const disk = doctor.checks.find((c) => c.name === "orbit data");
    expect(disk).toMatchObject({ ok: ready, warn: ready });
    expect(disk?.detail).toContain(`${freeGB}/`);
    if (!ready) {
      expect(doctor.ok).toBe(false);
      expect(disk?.detail).toMatch(/local Runs wait.*5 GB/);
    }
    const node = await probeNode(paths.data);
    expect(node.disk.freeGB).toBe(freeGB);
    expect(hostProtection(node) === null).toBe(ready);
  },
);

it("protects an output disk with free space but no free inodes, including the next lease", async () => {
  const { paths, state, store, resources, runs, launch } = fixture();
  const data = { ...state, bavail: state.bfree, ffree: 0 };
  statfs.mockImplementation(async (dir) => (dir === paths.home ? state : data));
  const status = await storageStatus(paths, store);
  expect(status.stateCheck.ok).toBe(true);
  expect(status.disk?.freeGB).toBeGreaterThan(10);
  expect(status.dataCheck).toMatchObject({ ok: false, detail: expect.stringMatching(/inodes/) });
  const node = NodeResources.parse(await probeNode(paths.data));
  expect(node.disk.freeInodes).toBe(0);
  expect(hostProtection(node)).toContain("no free inodes");
  resources.disk = node.disk;
  const queued = await runs.submit(spec);
  await runs.tick();
  expect(runs.get(queued.id)).toMatchObject({
    state: "queued",
    reason: expect.stringMatching(/inodes/),
  });
  expect(store.activeLeases()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  data.ffree = 42;
  resources.disk = (await probeNode(paths.data)).disk;
  expect((await storageStatus(paths, store)).dataCheck.ok).toBe(true);
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(queued.id);
});

it("keeps filesystems without inode counts schedulable", async () => {
  const { paths, state, store } = fixture();
  const data = { ...state, bavail: state.bfree, files: 0, ffree: 0 };
  statfs.mockImplementation(async (dir) => (dir === paths.home ? state : data));
  const node = await probeNode(paths.data);
  expect(node.disk.freeInodes).toBeUndefined();
  expect(hostProtection(node)).toBeNull();
  expect((await storageStatus(paths, store)).dataCheck.ok).toBe(true);
});

it.each(["EACCES", "EIO", "ENOENT"])("reports the data disk probe failure %s", async (code) => {
  const { paths, state, store, runs } = fixture();
  statfs.mockImplementation(async (dir) => {
    if (dir !== paths.home) throw Object.assign(new Error("probe failed"), { code });
    return state;
  });
  const status = await storageStatus(paths, store);
  expect(status.disk).toBeNull();
  expect(status.dataCheck.ok).toBe(false);
  expect(status.dataCheck.detail).toContain(code === "ENOENT" ? "not found" : code);
  const doctor = await runDoctor(paths);
  expect(doctor.checks).toContainEqual(status.dataCheck);
  const check = await runs.check(spec);
  expect(check.checks.find((c) => c.name === "output")?.detail).toContain(status.dataCheck.detail);
});

it.skipIf(process.geteuid?.() === 0)(
  "checks state write access before using cached space or staging Runs and Jobs",
  async () => {
    const { paths, store, runs, open, input } = evaluation(["task"]);
    const bench = open();
    cleanup.push(() => bench.stop());
    expect((await storageStatus(paths, store)).stateCheck.ok).toBe(true);
    chmodSync(paths.home, 0o500);
    try {
      await expect(runs.submit(spec)).rejects.toThrow(/ORBIT_HOME.*EACCES/);
      await expect(runs.submitRemote(remote)).rejects.toThrow(/ORBIT_HOME.*EACCES/);
      await expect(bench.submit(input)).rejects.toThrow(/ORBIT_HOME.*EACCES/);
      expect(readdirSync(paths.data)).toEqual([]);
      expect(store.listRuns()).toEqual([]);
      const { stateCheck, dataCheck } = await storageStatus(paths, store);
      expect(stateCheck).toMatchObject({ ok: false, detail: expect.stringContaining("EACCES") });
      expect(dataCheck.ok).toBe(true);
      const doctor = await runDoctor(paths);
      expect(doctor.ok).toBe(false);
      expect(doctor.checks).toContainEqual(stateCheck);
      expect(await runs.check(spec)).toMatchObject({ ok: false, checks: [stateCheck] });
    } finally {
      chmodSync(paths.home, 0o700);
    }
    expect((await stateDiskCheck(paths)).ok).toBe(true);
    expect((await runs.submit(spec)).state).toBe("queued");
  },
);

it.skipIf(process.geteuid?.() === 0).each(["local", "worker"])(
  "keeps the data root empty when state access changes during %s validation",
  async (placement) => {
    const { paths, store, runs } = fixture();
    const checks = runs as unknown as {
      preflight(): Promise<[]>;
      localBlocker(): Promise<null>;
    };
    const deny = () => chmodSync(paths.home, 0o500);
    if (placement === "local")
      vi.spyOn(checks, "preflight").mockImplementationOnce(async () => {
        deny();
        return [];
      });
    else
      vi.spyOn(checks, "localBlocker").mockImplementationOnce(async () => {
        deny();
        return null;
      });
    try {
      const submit = placement === "local" ? runs.submit(spec) : runs.submitRemote(remote);
      await expect(submit).rejects.toThrow(/ORBIT_HOME.*EACCES/);
    } finally {
      chmodSync(paths.home, 0o700);
    }
    expect(store.listRuns()).toEqual([]);
    expect(readdirSync(paths.data)).toEqual([]);
  },
);

it("invalidates an in-flight space reading when the state directory changes", async () => {
  const { paths, state } = fixture();
  const bound = bindStateHome(paths);
  const probe = Promise.withResolvers<StatsFs>();
  statfs.mockReturnValueOnce(probe.promise);
  const checking = stateDiskCheck(bound);
  const moved = `${bound.home}-moved`;
  renameSync(bound.home, moved);
  try {
    mkdirSync(bound.home);
    probe.resolve(state);
    expect(await checking).toMatchObject({
      ok: false,
      detail: expect.stringContaining("original ORBIT_HOME"),
    });
  } finally {
    renameSync(bound.home, `${bound.home}-other`);
    renameSync(moved, bound.home);
  }
  expect((await stateDiskCheck(bound)).ok).toBe(true);
  expect(statfs).toHaveBeenCalledTimes(2);
});

it("rejects new submissions before staging on a full state disk despite a healthy output disk", async () => {
  const { state, paths, runs, store } = fixture();
  state.bavail--;
  const doctor = await runDoctor(paths);
  expect(doctor.ok).toBe(false);
  expect(doctor.checks.find((c) => c.name === "orbit data")?.ok).toBe(true);
  const home = doctor.checks.find((c) => c.name === "orbit home");
  expect(home).toMatchObject({ ok: false, detail: expect.stringContaining(paths.home) });
  expect(home?.detail).toMatch(/255 MiB.*256 MiB/);
  expect(await runs.check(spec)).toMatchObject({ ok: false, checks: [home] });
  await expect(runs.submit(spec)).rejects.toThrow(/ORBIT_HOME/);
  await expect(runs.submitRemote(remote)).rejects.toThrow(/ORBIT_HOME/);
  expect(existsSync(paths.runs)).toBe(false);
  expect(store.listRuns()).toEqual([]);
  expect(store.activeLeases()).toEqual([]);
});

it("keeps accepted local and worker identities retrievable across a later state disk failure", async () => {
  const { state, paths, runs, store } = fixture();
  await runs.stop();
  const request = { requestId: randomUUID(), spec };
  const accepted = await runs.submit(request);
  const worker = await runs.submitRemote(remote);
  state.ffree = 0;
  expect((await stateDiskCheck(paths, true)).detail).toMatch(/no free inodes/);
  expect((await runs.submit(request)).id).toBe(accepted.id);
  expect((await runs.submitRemote(remote)).id).toBe(worker.id);
  await expect(runs.submit({ ...request, requestId: randomUUID() })).rejects.toThrow(/inodes/);
  expect(store.listRuns()).toHaveLength(2);
});

it.each(["local", "worker"])(
  "rolls back a %s submission when state space runs out during preflight",
  async (kind) => {
    const { paths, state, store, runs, resources, probe } = fixture();
    resources.disk.freeGB = 3;
    const request = { requestId: randomUUID(), spec };
    const submit = () => (kind === "local" ? runs.submit(request) : runs.submitRemote(remote));
    probe.mockImplementationOnce(async () => {
      state.bavail = 0;
      await stateDiskCheck(paths, true);
      return resources;
    });
    await expect(submit()).rejects.toThrow(/ORBIT_HOME/);
    expect(store.listRuns()).toEqual([]);
    expect(existsSync(paths.runs) ? readdirSync(paths.runs) : []).toEqual([]);
    state.bavail = 256 * 256;
    await stateDiskCheck(paths, true);
    const accepted = await submit();
    expect((await submit()).id).toBe(accepted.id);
    expect(store.listRuns()).toHaveLength(1);
  },
);

it("uses the latest state reading before leasing after a slow scheduler probe", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const { paths, state, store, runs, resources, probe, launch } = fixture();
  resources.disk.freeGB = 3;
  const accepted = await runs.submit(spec);
  await runs.tick();
  const waiting = runs.get(accepted.id);
  resources.disk.freeGB = 500;
  const gate = Promise.withResolvers<NodeResources>();
  probe.mockReturnValueOnce(gate.promise);
  const pass = runs.tick();
  state.bavail = 0;
  await stateDiskCheck(paths, true);
  gate.resolve(resources);
  await pass;
  expect(runs.get(accepted.id)).toEqual(waiting);
  expect(store.activeLeases()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  state.bavail = 256 * 256;
  await stateDiskCheck(paths, true);
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(accepted.id);
  expect(statfs).toHaveBeenCalledTimes(3);
});

it("waits for a healthy worker admission report before remote dispatch", async () => {
  const { paths, state, runs, resources, store } = fixture();
  state.bavail = 0;
  const worker = NodeResources.parse({ ...(await runs.resources()), node: "worker" });
  state.bavail = 256 * 256;
  await stateDiskCheck(paths, true);
  resources.disk.freeGB = 3;
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({
    nodes: () => [
      { name: "worker", online: true, leases: [], profiles: [], datasets: [], resources: worker },
    ],
    dispatch,
    cancel: async () => {},
  });
  const accepted = await runs.submit(spec);
  const target = { mode: "target", node: "worker" } as const;
  await runs.tick();
  expect(await runs.previewPlacement(accepted.id, target)).toMatchObject({
    status: "wait",
    reason: expect.stringContaining("ORBIT_HOME"),
  });
  expect(dispatch).not.toHaveBeenCalled();
  expect(store.openSyncs()).toEqual([]);
  worker.admission = { starting: 0, maxStarting: 4, reason: null };
  expect((await runs.previewPlacement(accepted.id, target)).status).toBe("ready");
  await runs.tick();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(runs.get(accepted.id)).toMatchObject({ node: "worker", remote: true });
});

it("pauses queued work without per-Run writes or remote fallback and resumes after recovery", async () => {
  const { state, paths, runs, resources, launch, store } = fixture();
  resources.disk.freeGB = 3;
  const accepted = await runs.submit(spec);
  await runs.tick();
  const waiting = runs.get(accepted.id);
  expect(waiting?.reason).toContain("data disk has 3 GB free");
  const dispatch = vi.fn(async () => ({ ok: true as const }));
  runs.setRemote({
    nodes: () => [
      {
        name: "worker",
        online: true,
        leases: [],
        profiles: [],
        datasets: [],
        resources: { ...resources, disk: { ...resources.disk, freeGB: 500 } },
      },
    ],
    dispatch,
    cancel: async () => {},
  });
  state.bavail = 0;
  await stateDiskCheck(paths, true);
  await runs.tick();
  resources.disk.freeGB = 500;
  await runs.tick();
  expect(runs.get(accepted.id)).toEqual(waiting);
  expect(store.activeLeases()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  const blocked = (await runs.resources()).admission?.reason;
  expect(blocked).toMatch(/Orbit state disk.*orbit doctor.*ORBIT_HOME/);
  expect(blocked).not.toContain(paths.home);
  expect(await runs.previewPlacement(accepted.id, { mode: "manual" })).toMatchObject({
    status: "blocked",
    reason: expect.stringContaining("ORBIT_HOME"),
  });
  state.bavail = 256 * 256;
  expect((await stateDiskCheck(paths, true)).ok).toBe(true);
  expect((await runs.resources()).admission?.reason).toBeNull();
  await runs.tick();
  expect(launch).toHaveBeenCalledExactlyOnceWith(accepted.id);
  expect(store.activeLeases()).toHaveLength(1);
});

it("waits for the original volume before taking a lease despite free space on its replacement", async () => {
  const { paths, runs, resources, launch, store } = fixture();
  resources.disk.freeGB = 3;
  const accepted = await runs.submit(spec);
  await runs.tick();
  const moved = `${paths.data}-offline`;
  renameSync(paths.data, moved);
  mkdirSync(paths.data);
  resources.disk.freeGB = 500;
  await runs.tick();
  expect(store.activeLeases()).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  expect((await runs.resources()).admission?.reason).toContain("ORBIT_DATA");
  expect((await runs.check(spec)).ok).toBe(false);
  expect((await runDoctor(paths)).checks.find((c) => c.name === "orbit data")).toMatchObject({
    ok: false,
    detail: expect.stringContaining(paths.data),
  });
  expect(await runs.previewPlacement(accepted.id, { mode: "auto" })).toMatchObject({
    status: "blocked",
  });
  expect(readdirSync(paths.data)).toEqual([]);
  renameSync(paths.data, `${paths.data}-other`);
  renameSync(moved, paths.data);
  await runs.tick();
  expect(launch).toHaveBeenCalledTimes(1);
});

it("shares in-flight reads, fails closed with the filesystem error and expires the result", async () => {
  vi.useFakeTimers();
  const { paths, runs } = fixture();
  statfs.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
  const checks = await Promise.all([stateDiskCheck(paths), stateDiskCheck(paths, true)]);
  expect(checks[0]).toMatchObject({ ok: false, detail: expect.stringContaining("EACCES") });
  expect(checks[1]).toEqual(checks[0]);
  vi.advanceTimersByTime(1999);
  await expect(runs.submit(spec)).rejects.toThrow(/EACCES/);
  expect(statfs).toHaveBeenCalledExactlyOnceWith(paths.home);
  vi.advanceTimersByTime(1);
  expect((await stateDiskCheck(paths)).ok).toBe(true);
  expect(statfs).toHaveBeenCalledTimes(2);
});

function evaluation(tasks: string[]) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const { paths, runs, store, state, probe, resources, launch } = fixture();
  vi.spyOn(runs, "tick").mockResolvedValue();
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: "fixture", path: paths.home, adapter: "manifest" });
  const open = () => new BenchService({ store, paths, runs, registry, self: [process.execPath] });
  const input = {
    requestId: randomUUID(),
    benchmark: "fixture",
    methods: [{ name: "m", agent: "empty" }],
    tasks,
  };
  vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: tasks.map((id) => ({ id, title: null, supported: true, reason: null })),
    }),
  );
  const solve = vi
    .spyOn(AdapterClient.prototype, "solve")
    .mockResolvedValue({ spec, issues: [] })
    .mockImplementationOnce(async () => {
      // The disk became full after the adapter began and before Run submission.
      state.bavail = 0;
      await stateDiskCheck(paths, true);
      return { spec, issues: [] };
    });
  const verify = vi
    .spyOn(AdapterClient.prototype, "verify")
    .mockResolvedValue({ spec, issues: [] });
  return { paths, runs, store, state, probe, resources, open, input, solve, verify, launch };
}

async function activeTrial() {
  const f = evaluation(["task"]);
  f.solve.mockReset().mockResolvedValue({ spec, issues: [] });
  const bench = f.open();
  cleanup.push(() => bench.stop());
  const job = await bench.submit(f.input);
  const trial = () => f.store.trials(job.id)[0];
  await vi.waitFor(() => expect(trial()?.state).toBe("solving"));
  await vi.advanceTimersByTimeAsync(5);
  const run = f.store.listRuns()[0];
  if (!run) throw new Error("missing solve");
  return { ...f, bench, job, run, trial };
}

it("updates only queued stop intent and publishes each affected Run once after commit", async () => {
  const { paths, store, runs, run } = await activeTrial();
  const queued = { ...run, note: "保留 / 🛰", folder: "examples/queued" };
  const running = {
    ...run,
    id: "other",
    state: "running" as const,
    startedAt: new Date().toISOString(),
  };
  store.putRun(queued);
  store.putRun(running);
  vi.mocked(runs.tick).mockClear();
  const change = vi.fn();
  runs.on("change", change);
  const second = new Store(paths.db, { readOnly: true });
  try {
    store.tx(() => {
      runs.markQueuedStops([run.id, running.id, "missing", run.id]);
      expect(change).not.toHaveBeenCalled();
      expect(runs.tick).not.toHaveBeenCalled();
      expect(second.getRun(run.id)).toEqual(queued);
    });
    const saved = { ...queued, stopRequested: "cancel" };
    expect(second.getRun(run.id)).toEqual(saved);
    expect(second.getRun(running.id)).toEqual(running);
    runs.markQueuedStops([run.id]);
    expect(runs.tick).toHaveBeenCalledOnce();
    expect(change).toHaveBeenCalledExactlyOnceWith({
      run: saved,
      event: expect.objectContaining({ kind: "cancel" }),
    });
    expect(store.events(run.id).filter((event) => event.kind === "cancel")).toHaveLength(1);
  } finally {
    second.close();
  }
});

it("rolls back the whole Job cancellation if the second queued stop cannot be saved", async () => {
  const { store, runs, open, input, solve } = evaluation(["a", "b", "c"]);
  solve.mockReset().mockResolvedValue({ spec, issues: [] });
  const bench = open();
  cleanup.push(() => bench.stop());
  const job = await bench.submit(input);
  await vi.waitFor(() => expect([...store.queuedRuns()]).toHaveLength(3));
  const cancel = vi.spyOn(runs, "cancel");
  const changed = vi.fn();
  runs.on("change", changed);
  store.db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON events
    WHEN NEW.kind='cancel' AND EXISTS (SELECT 1 FROM events WHERE kind='cancel')
    BEGIN SELECT RAISE(ABORT, 'second stop failed'); END`);
  await expect(bench.cancel(job.id)).rejects.toThrow("second stop failed");
  expect(store.jobState(job.id)).toBe("running");
  expect([...store.queuedRuns()].map((run) => run.stopRequested)).toEqual([null, null, null]);
  expect(changed).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  store.db.exec("DROP TRIGGER reject_second");
  await bench.cancel(job.id);
  expect(store.listRuns().map((run) => run.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
});

it("discards a proposal if a queued stop was committed during the resource probe", async () => {
  const { runs, store, probe, resources, bench, job, run, launch } = await activeTrial();
  const gate = Promise.withResolvers<NodeResources>();
  probe.mockClear().mockReturnValueOnce(gate.promise);
  vi.mocked(runs.tick).mockRestore();
  const tick = runs.tick();
  await vi.waitFor(() => expect(probe).toHaveBeenCalled());
  const cancel = runs.cancel.bind(runs);
  const resume = Promise.withResolvers<void>();
  vi.spyOn(runs, "cancel").mockImplementationOnce(async (id) => {
    await resume.promise;
    return cancel(id);
  });
  const cancelling = bench.cancel(job.id);
  gate.resolve(resources);
  try {
    await tick;
    expect(store.getRun(run.id)).toMatchObject({ state: "queued", stopRequested: "cancel" });
    expect(store.activeLeases()).toEqual([]);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await cancelling;
  }
});

it("rescans the queue once for a cancelled Job, without loading its stopping Runs", async () => {
  const tasks = Array.from({ length: 40 }, (_, i) => `sample-${i}`);
  const { store, runs, open, input, solve, launch } = evaluation(tasks);
  solve.mockReset().mockResolvedValue({ spec, issues: [] });
  const bench = open();
  cleanup.push(() => bench.stop());
  const job = await bench.submit(input);
  await vi.waitFor(() => expect([...store.queuedRuns()]).toHaveLength(tasks.length));
  vi.mocked(runs.tick).mockRestore();
  const read = store.queuedRuns.bind(store);
  const scans = vi.spyOn(store, "queuedRuns").mockImplementation((scope) => [...read(scope)]);
  await bench.cancel(job.id);
  expect(scans).toHaveBeenCalledOnce();
  expect(scans.mock.results[0]?.value).toEqual([]);
  expect(launch).not.toHaveBeenCalled();
  expect(store.listRuns().every((r) => r.state === "cancelled" && r.cleanup === "done")).toBe(true);
});

it("never leases later siblings while the first cancellation is still completing", async () => {
  const { store, runs, open, input, solve, launch } = evaluation(["a", "b", "c"]);
  solve.mockReset().mockResolvedValue({ spec, issues: [] });
  const bench = open();
  cleanup.push(() => bench.stop());
  const job = await bench.submit(input);
  await vi.waitFor(() => expect([...store.queuedRuns()]).toHaveLength(3));
  const cancel = runs.cancel.bind(runs);
  const first = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(runs, "cancel").mockImplementationOnce(async (id) => {
    const result = await cancel(id);
    first.resolve();
    await resume.promise;
    return result;
  });
  vi.mocked(runs.tick).mockRestore();
  const cancelling = bench.cancel(job.id);
  try {
    await first.promise;
    await runs.tick();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await cancelling;
  }
  expect(store.listRuns().map((r) => r.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
});

it("retries a durable cancellation when SQLite rejects the final event", async () => {
  const { bench, store, job, run, trial, launch } = await activeTrial();
  store.db.exec(`CREATE TRIGGER reject_finish BEFORE INSERT ON events
    WHEN NEW.kind='cancelled' BEGIN SELECT RAISE(ABORT, 'cancel event rejected'); END`);
  await bench.cancel(job.id);
  await vi.advanceTimersByTimeAsync(10);
  expect(store.getRun(run.id)).toMatchObject({ state: "queued", stopRequested: "cancel" });
  expect(store.jobState(job.id)).toBe("cancelled");
  store.db.exec("DROP TRIGGER reject_finish");
  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() =>
    expect(store.getRun(run.id)).toMatchObject({ state: "cancelled", cleanup: "done" }),
  );
  expect(trial()?.outcome?.cleanup).toBe("done");
  expect(store.events(run.id).filter((event) => event.kind === "cancelled")).toHaveLength(1);
  expect(launch).not.toHaveBeenCalled();
});

it("detaches stopped benchmark observers and restores each once on restart", () => {
  const { open, runs } = evaluation(["task"]);
  const before = runs.listenerCount("change");
  const bench = open();
  cleanup.push(() => bench.stop());
  const active = runs.listenerCount("change");
  expect(active).toBeGreaterThan(before);
  bench.start();
  expect(runs.listenerCount("change")).toBe(active);
  bench.stop();
  expect(runs.listenerCount("change")).toBe(before);
  bench.start();
  expect(runs.listenerCount("change")).toBe(active);
  bench.stop();
  expect(runs.listenerCount("change")).toBe(before);
});

it.each(["retry", "restart"])(
  "resumes a committed queued stop after a read-only interval via %s",
  async (mode) => {
    const { bench, store, job, runs, run, trial, verify, launch, paths, probe } =
      await activeTrial();
    const cancel = runs.cancel.bind(runs);
    vi.spyOn(runs, "cancel").mockImplementationOnce((id) => {
      store.db.exec("PRAGMA query_only = ON");
      return cancel(id);
    });
    await bench.cancel(job.id);
    await vi.advanceTimersByTimeAsync(5);
    expect(store.jobState(job.id)).toBe("cancelled");
    expect(store.getRun(run.id)).toMatchObject({ state: "queued", stopRequested: "cancel" });
    store.db.exec("PRAGMA query_only = OFF");
    vi.mocked(runs.tick).mockRestore();
    await runs.tick();
    expect(launch).not.toHaveBeenCalled();
    if (mode === "restart") {
      bench.stop();
      await runs.stop();
      const reopened = new Store(paths.db);
      const next = new RunService({ store: reopened, paths, probe, reconcileMs: 0 });
      vi.spyOn(next, "tick").mockResolvedValue();
      try {
        await next.start();
        expect(reopened.getRun(run.id)).toMatchObject({
          state: "cancelled",
          cleanup: "done",
          lease: null,
        });
        expect(reopened.events(run.id).filter((event) => event.kind === "cancelled")).toHaveLength(
          1,
        );
      } finally {
        await next.stop();
        reopened.close();
      }
      return;
    }
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(trial()?.state).toBe("done"));
    await vi.waitFor(() =>
      expect(store.getRun(run.id)).toMatchObject({ state: "cancelled", cleanup: "done" }),
    );
    expect(trial()?.outcome?.cleanup).toBe("done");
    expect(store.events(run.id).filter((event) => event.kind === "cancelled")).toHaveLength(1);
    expect(verify).not.toHaveBeenCalled();
  },
);

it("rechecks a Run notification when reading the Trial links was temporarily unavailable", async () => {
  const { store, runs, run, trial, verify } = await activeTrial();
  const now = new Date().toISOString();
  const done = {
    ...run,
    state: "succeeded" as const,
    exitCode: 0,
    startedAt: now,
    endedAt: now,
    cleanup: "done" as const,
  };
  store.putRun(done);
  vi.spyOn(store.db, "prepare").mockImplementationOnce(() => {
    throw Object.assign(new Error("fixture busy"), { code: "ERR_SQLITE_ERROR", errcode: 517 });
  });
  expect(() => runs.emit("change", { run: done })).not.toThrow();
  expect(trial()?.state).toBe("solving");
  await vi.advanceTimersByTimeAsync(3_000);
  await vi.waitFor(() => expect(trial()?.state).toBe("verifying"));
  expect(verify).toHaveBeenCalledOnce();
  expect(store.listRuns()).toHaveLength(2);
});

it("does not reparse a running Job's plan or advance its Trials for live Run updates", async () => {
  const { store, runs, run, trial, verify } = await activeTrial();
  const jobs = vi.spyOn(store, "getJob");
  const trials = vi.spyOn(store, "getTrial");
  for (let i = 0; i < 200; i++) runs.emit("change", { run: { ...run, note: String(i) } });
  await vi.advanceTimersByTimeAsync(5);
  expect(jobs).not.toHaveBeenCalled();
  expect(trials).not.toHaveBeenCalled();
  expect(trial()?.state).toBe("solving");
  expect(verify).not.toHaveBeenCalled();
});

it("rolls back only unaccepted candidate copies while SQLite is full", async () => {
  const { paths, runs, store, open, input, solve } = evaluation(["task"]);
  const source = join(paths.home, "candidate-source");
  mkdirSync(source);
  writeFileSync(join(source, "main.py"), "print(4)\n");
  const candidate = {
    source,
    digest: inspectCandidate(source),
    command: ["python3", "/orbit-candidate/main.py"],
  };
  vi.mocked(AdapterClient.prototype.tasks).mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: [{ id: "task", title: null, supported: true, reason: null }],
      capabilities: {
        methods: ["external"],
        conditions: {},
        scoreKind: "binary",
        rescore: "score",
        candidateProtocol: "orbit.candidate/1",
      },
    }),
  );
  solve.mockReset().mockImplementation(async (trial) => {
    mkdirSync(trial.staging, { recursive: true });
    writeFileSync(join(trial.staging, "adapter.txt"), "keep");
    return {
      spec: {
        image: "fixture",
        agentTask: {
          instruction: "Solve",
          input: { kind: "text", questions: [{ id: "one", prompt: "2+2" }] },
        },
      },
      issues: [],
    };
  });
  const bench = open();
  cleanup.push(() => bench.stop());
  const db = store.db;
  const rejected = vi.fn(() => 1);
  db.function("observe_retry", rejected);
  db.exec(`CREATE TABLE capacity_probe (data BLOB);
    CREATE TRIGGER no_space BEFORE INSERT ON runs
    BEGIN SELECT observe_retry(); INSERT INTO capacity_probe VALUES (zeroblob(8000000)); END;`);
  db.exec(
    `PRAGMA max_page_count = ${Number(db.prepare("PRAGMA page_count").get()?.page_count) + 32}`,
  );
  const job = await bench.submit({
    ...input,
    methods: [{ name: "m", agent: "external", candidate }],
  });
  const trial = () => store.trials(job.id)[0];
  const first = trial();
  if (!first) throw new Error("missing candidate Trial");
  const staging = join(paths.bench, job.id, first.id);
  for (let i = 1; i <= 3; i++) {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledTimes(i));
    await vi.advanceTimersByTimeAsync(5);
    expect(trial()?.state).toBe("pending");
    expect(store.listRuns()).toHaveLength(0);
    expect(readdirSync(staging)).toEqual(["adapter.txt"]);
    if (i < 3) await vi.advanceTimersByTimeAsync(3000);
  }
  db.exec("PRAGMA max_page_count = 100000; DROP TRIGGER no_space");
  const listener = vi.fn(() => {
    throw new Error("fixture after-commit listener");
  });
  runs.once("change", listener);
  await vi.advanceTimersByTimeAsync(3000);
  await vi.waitFor(() => expect(trial()?.state).toBe("solving"));
  expect(listener).toHaveBeenCalledOnce();
  expect(store.listRuns()).toHaveLength(1);
  const copy = store.listRuns()[0]?.spec.mounts.find((m) => m.target === "/orbit-candidate");
  if (!copy?.source) throw new Error("missing candidate snapshot");
  expect(readFileSync(join(copy.source, "main.py"), "utf8")).toBe("print(4)\n");
  expect(readdirSync(staging)).toHaveLength(2);
});

it.each(["solve", "verify", "result"])(
  "resumes an accepted trial after SQLite fills during %s without adding attempts",
  async (phase) => {
    const { runs, store, open, input, solve } = evaluation(["task"]);
    solve.mockReset().mockResolvedValue({ spec, issues: [] });
    vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
      score: 1,
      maxScore: 1,
      invalid: false,
      issues: [],
    });
    const bench = open();
    cleanup.push(() => bench.stop());
    const fault = vi.fn(() => 1);
    const db = store.db;
    db.function("observe_capacity", fault);
    const at =
      phase === "result"
        ? "UPDATE ON trials WHEN NEW.state = 'done'"
        : `INSERT ON runs WHEN json_extract(NEW.doc, '$.spec.tags.phase') = '${phase}'`;
    db.exec(`CREATE TABLE capacity_probe (data BLOB);
      CREATE TRIGGER no_space BEFORE ${at}
      BEGIN SELECT observe_capacity(); INSERT INTO capacity_probe VALUES (zeroblob(8000000)); END;`);
    const pages = Number(db.prepare("PRAGMA page_count").get()?.page_count);
    db.exec(`PRAGMA max_page_count = ${pages + 32}`);
    const job = await bench.submit(input);
    const trial = () => store.trials(job.id)[0];
    const complete = async (stage: "solve" | "verify") => {
      const state = stage === "solve" ? "solving" : "verifying";
      await vi.waitFor(() => expect(trial()?.state).toBe(state));
      const run = store.listRuns().find((r) => r.spec.tags.phase === stage);
      if (!run) throw new Error(`missing ${stage}`);
      prepareRunOutput(runs.dirs(run.id));
      const now = new Date().toISOString();
      const done = {
        ...run,
        state: "succeeded" as const,
        exitCode: 0,
        cleanup: "done" as const,
        startedAt: now,
        endedAt: now,
      };
      store.putRun(done);
      runs.emit("change", { run: done });
      return runs.dirs(run.id).metrics;
    };
    if (phase !== "solve") await complete("solve");
    const metrics = phase === "result" ? await complete("verify") : undefined;
    await vi.waitFor(() => expect(fault).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(5);
    const state = phase === "solve" ? "pending" : phase === "verify" ? "solving" : "verifying";
    expect(trial()).toMatchObject({ state, outcome: null });
    expect(store.latestReport(job.id)).toBeNull();
    if (metrics) expect(readFileSync(metrics, "utf8")).toBe("");
    db.exec("PRAGMA max_page_count = 100000; DROP TRIGGER no_space");
    await vi.advanceTimersByTimeAsync(3000);
    const next = phase === "solve" ? "solving" : phase === "verify" ? "verifying" : "done";
    await vi.waitFor(() => expect(trial()?.state).toBe(next));
    expect(store.listRuns()).toHaveLength(phase === "solve" ? 1 : 2);
    if (metrics) {
      expect(trial()?.outcome?.evaluation).toBe("valid");
      expect(
        readFileSync(metrics, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([{ "bench/score": 100 }]);
      expect(store.reports(job.id)).toHaveLength(1);
    }
  },
);

it.each(["recover", "cancel"])(
  "keeps a trial pending on a replacement volume until %s",
  async (action) => {
    const { paths, store, open, input, solve, state } = evaluation(["task"]);
    const bench = open();
    cleanup.push(() => bench.stop());
    const job = await bench.submit(input);
    await vi.waitFor(() => expect(solve).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(3_000);
    const moved = `${paths.data}-saved`;
    renameSync(paths.data, moved);
    mkdirSync(paths.data);
    state.bavail = 256 * 256;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(store.trials(job.id)[0]).toMatchObject({
      state: "pending",
      outcome: null,
      solveRunId: null,
    });
    expect(store.listRuns()).toEqual([]);
    expect(solve).toHaveBeenCalledOnce();
    if (action === "cancel") {
      await bench.cancel(job.id);
      await vi.waitFor(() => expect(store.trials(job.id)[0]?.state).toBe("done"));
    }
    expect(readdirSync(paths.data)).toEqual([]);
    renameSync(paths.data, `${paths.data}-other`);
    renameSync(moved, paths.data);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(store.listRuns()).toHaveLength(action === "cancel" ? 0 : 1);
    expect(solve).toHaveBeenCalledTimes(action === "cancel" ? 1 : 2);
  },
);

it.each(["adapter", "preflight"])(
  "leaves deferred trials open if the service stops during %s and resumes each once",
  async (phase) => {
    const { open, input, state, store, probe, resources, solve, runs } = evaluation(["a", "b"]);
    let bench = open();
    cleanup.push(() => bench.stop());
    const job = await bench.submit(input);
    await vi.waitFor(() => expect(solve).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(store.trials(job.id).map((t) => t.state)).toEqual(["pending", "pending"]);
    const gate = Promise.withResolvers<void>();
    const submit = vi.spyOn(runs, "submit");
    if (phase === "adapter")
      solve.mockImplementationOnce(async () => {
        await gate.promise;
        return { spec, issues: [] };
      });
    else
      probe.mockImplementationOnce(async () => {
        await gate.promise;
        return resources;
      });
    state.bavail = 256 * 256;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(solve).toHaveBeenCalledTimes(2);
    bench.stop();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(solve).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(phase === "adapter" ? 0 : 1);
    expect(store.listRuns()).toEqual([]);
    expect(store.trials(job.id).map((t) => t.state)).toEqual(["pending", "pending"]);
    bench = open();
    bench.start();
    await vi.waitFor(() => expect(store.listRuns()).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(store.trials(job.id).map((t) => t.state)).toEqual(["solving", "solving"]);
    expect(solve).toHaveBeenCalledTimes(4);
    expect(store.listRuns()).toHaveLength(2);
  },
);

it.each(["retry", "restart"])(
  "defers an accepted trial through %s without misclassifying it or blocking cancellation",
  async (recovery) => {
    const { paths, runs, store, state, open, input, solve, verify } = evaluation(["task"]);
    let bench = open();
    cleanup.push(() => bench.stop());
    const job = await bench.submit(input);
    const trial = () => store.trials(job.id)[0];
    await vi.waitFor(() => expect(solve).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(trial()).toMatchObject({ state: "pending", outcome: null, solveRunId: null });
    expect(store.listRuns()).toEqual([]);
    expect((await bench.submit(input)).id).toBe(job.id);
    await expect(bench.check(input)).rejects.toThrow(/ORBIT_HOME/);
    await expect(bench.submit({ ...input, requestId: randomUUID() })).rejects.toThrow(/ORBIT_HOME/);
    expect(store.listJobs()).toHaveLength(1);
    state.bavail = 256 * 256;
    if (recovery === "restart") {
      bench.stop();
      await stateDiskCheck(paths, true);
      bench = open();
      bench.start();
    }
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(() => expect(trial()?.state).toBe("solving"));
    expect(solve).toHaveBeenCalledTimes(2);
    const [run] = store.listRuns();
    if (!run) throw new Error("missing solve");
    state.bavail = 0;
    await stateDiskCheck(paths, true);
    const now = new Date().toISOString();
    const done = {
      ...run,
      state: "succeeded" as const,
      exitCode: 0,
      cleanup: "done" as const,
      startedAt: now,
      endedAt: now,
    };
    store.putRun(done);
    runs.emit("change", { run: done });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(trial()).toMatchObject({ state: "solving", verifyRunId: null, outcome: null });
    await bench.cancel(job.id);
    await vi.waitFor(() => expect(trial()?.state).toBe("done"));
    expect(trial()?.outcome).toMatchObject({ evaluation: "unknown", cleanup: "done" });
    state.bavail = 256 * 256;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(verify).not.toHaveBeenCalled();
    expect(store.listRuns()).toHaveLength(1);
  },
);
