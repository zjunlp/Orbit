// Real store and adapter planning with explicit submission/scoring fakes; no runs are executed.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStore } from "../src/auth/index.ts";
import { jobRevision } from "../src/bench/hub.ts";
import { AdapterClient, AdapterError } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService, summarize } from "../src/bench/service.ts";
import { formatJob } from "../src/cli/bench-format.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchCatalog,
  BenchCompare,
  BenchJob,
  BenchJobDetail,
  BenchUsage,
  MetricSpec,
  Outcome,
  Run,
  Trial,
} from "../src/contracts/index.ts";
import { type AppDeps, createApp } from "../src/daemon/app.ts";
import { AgentRegistry } from "../src/harness/registry.ts";
import { RunService } from "../src/runs/service.ts";
import { Store } from "../src/store/index.ts";

const homes: string[] = [];
const stores: Store[] = [];
const at = "2026-10-16T00:00:00.000Z";
const task = "math.example";
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const store of stores.splice(0)) store.close();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const write = (file: string, text: string) => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};

function fixture(adapter = "harbor") {
  const home = mkdtempSync(join(tmpdir(), "orbit-bench-service-"));
  homes.push(home);
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  stores.push(store);
  const auth = new AuthStore(paths.auth);
  const runs = new RunService({ store, paths, probe: vi.fn(), auth });
  const registry = new BenchmarkRegistry(paths.benchmarks);
  const source = join(home, "checkout");
  mkdirSync(source);
  registry.put({ name: "fixture", path: source, adapter });
  const log = vi.fn<(msg: string) => void>();
  const bench = new BenchService({
    store,
    paths,
    runs,
    registry,
    auth,
    log,
    self: [process.execPath, fileURLToPath(new URL("../src/bin.ts", import.meta.url))],
  });
  const run = Run.parse({
    id: "solve",
    spec: { command: ["true"], backend: "process" },
    state: "succeeded",
    reason: null,
    exitCode: 0,
    node: "fixture",
    image: null,
    containerId: null,
    lease: null,
    code: null,
    cleanup: "done",
    note: "",
    createdAt: at,
    startedAt: at,
    endedAt: at,
  });
  const job = BenchJob.parse({
    id: "job",
    spec: { benchmark: "fixture", tasks: [task], methods: [{ name: "empty", agent: "empty" }] },
    state: "running",
    createdAt: at,
    endedAt: null,
  });
  const trial = Trial.parse({
    id: "job.1",
    jobId: job.id,
    task,
    method: "empty",
    seed: 1,
    state: "pending",
    solveRunId: null,
    verifyRunId: null,
    outcome: null,
    createdAt: at,
    endedAt: null,
  });
  const submit = vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const queued = Run.parse({ ...run, id: "submitted", spec, state: "queued", startedAt: null });
    store.putRun(queued);
    options?.onAccepted?.(queued);
    return queued;
  });
  return { home, paths, source, store, runs, registry, bench, run, job, trial, submit, auth, log };
}

it.each([
  "harbor",
  "/old/examples/bench-adapters/harbor-suites/adapter.ts",
  "/old/examples/bench-adapters/rle-bench/adapter.py",
])("preserves the historical outcome when rescoring a retired %s snapshot", (adapter) => {
  const f = fixture();
  const snapshot = { ...f.bench.library.benchmark("fixture"), adapter };
  const job = BenchJob.parse({
    ...f.job,
    state: "done",
    endedAt: at,
    benchmarkSnapshot: snapshot,
    capabilities: { methods: ["empty"], conditions: {}, scoreKind: "scalar", rescore: "evidence" },
  });
  f.store.putJob(job);
  f.store.putRun(f.run);
  mkdirSync(f.runs.dirs(f.run.id).output, { recursive: true });
  const trial = Trial.parse({
    ...f.trial,
    state: "done",
    endedAt: at,
    solveRunId: f.run.id,
    outcome: {
      score: 1,
      maxScore: 1,
      execution: "succeeded",
      evaluation: "valid",
      cleanup: "done",
      issues: [],
    },
  });
  f.store.putTrial(trial);
  f.registry.put({ name: "fixture", path: f.source, adapter: "manifest" });
  expect(() => f.bench.rescore(job.id)).toThrow("does not support rescoring");
  expect(f.store.getTrial(trial.id)).toEqual(trial);
  expect(f.store.getJob(job.id)).toEqual(job);
  expect(f.submit).not.toHaveBeenCalled();
});

it("serves the supported benchmark library before any local registration or run", async () => {
  const f = fixture();
  f.registry.remove("fixture");
  const listing = vi.spyOn(AdapterClient.prototype, "tasks");
  const app = createApp({ token: "fixture", runs: f.runs, bench: f.bench } as AppDeps);
  const response = await app.request("/api/v1/bench/catalog", {
    headers: { authorization: "Bearer fixture" },
  });
  expect(response.status).toBe(200);
  const catalog = BenchCatalog.parse(await response.json());
  expect(catalog.entries).toEqual([]);
  expect(catalog.supported).toHaveLength(64);
  expect(catalog.supported.every((row) => row.registrationNames.length === 0)).toBe(true);
  expect(listing).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
});

it("uses the same cached task-to-route links in static discovery and preparation without dispatch", async () => {
  const f = fixture("manifest");
  const capabilities = {
    identity: { id: "cua-lite", name: "CUA-Lite collection" },
    conditions: {},
    methods: ["cli", "external", "empty"],
    scoreKind: "binary",
    rescore: "none",
  };
  const listing = vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: ["browsergym.miniwob", "webharbor.webvoyager"].map((suite) => ({
        id: `${suite}@case`,
        tags: { suite },
        title: null,
        supported: true,
        reason: null,
      })),
      capabilities,
    }),
  );
  const app = createApp({ token: "fixture", runs: f.runs, bench: f.bench } as AppDeps);
  const discover = async () => {
    const response = await app.request("/api/v1/bench/catalog?static=1", {
      headers: { authorization: "Bearer fixture" },
    });
    expect(response.status).toBe(200);
    return BenchCatalog.parse(await response.json());
  };
  const initial = await discover();
  expect(initial.supported).toHaveLength(64);
  expect(initial.entries).toEqual([]);
  expect(initial.supported.every((row) => !row.registrationNames.length)).toBe(true);
  f.bench.library.preparation.catalog();
  expect(listing).not.toHaveBeenCalled();

  await f.bench.library.register(f.bench.library.benchmark("fixture"));
  const cached = await discover();
  const recipes = f.bench.library.preparation.catalog().recipes;
  expect(cached.supported.find((f) => f.id === "miniwob")?.integrations).toMatchObject([
    { id: "browsergym", registrationNames: [] },
    { id: "cua-lite", registrationNames: ["fixture"] },
  ]);
  expect(recipes.find((r) => r.id === "miniwob")?.registrationNames).toEqual([]);
  expect(recipes.find((r) => r.id === "webvoyager")?.registrationNames).toEqual(["fixture"]);
  expect(
    f.bench.library.preparation.preview("miniwob", { integration: "cua-lite" }).registrationNames,
  ).toEqual(["fixture"]);
  expect(f.bench.library.preparation.preview("miniwob", {}).registrationNames).toEqual([]);
  expect(listing).toHaveBeenCalledOnce();
  await f.bench.library.currentInfo(f.bench.library.benchmark("fixture"));
  expect(await discover()).toEqual(cached);
  f.registry.put({
    name: "fixture",
    path: f.source,
    adapter: "manifest",
    config: { changed: "yes" },
  });
  expect((await discover()).supported.every((row) => !row.registrationNames.length)).toBe(true);
  expect(listing).toHaveBeenCalledTimes(2);
});

it("retains the successful task-list timestamp after a failed refresh while backing off retries", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date("2026-12-02T00:00:00Z"));
    const f = fixture();
    const listing = vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
      AdapterTasksResponse.parse({
        tasks: [{ id: "old-task", title: null, supported: true, reason: null }],
      }),
    );
    await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
    const first = f.bench.catalog().entries[0]?.listing;
    expect(first?.at).toBe("2026-12-02T00:00:00.000Z");
    vi.setSystemTime(new Date("2026-12-02T00:11:00Z"));
    listing.mockRejectedValueOnce(new Error("Explicit failed task refresh"));
    await expect
      .poll(() => f.bench.catalog().entries[0]?.listingError)
      .toBe("Explicit failed task refresh");
    expect(f.bench.catalog().entries[0]?.listing).toEqual(first);
    for (let i = 0; i < 5; i++) {
      f.bench.catalog();
      await setImmediate();
    }
    expect(listing).toHaveBeenCalledTimes(2);
    vi.setSystemTime(new Date("2026-12-02T00:22:00Z"));
    await expect.poll(() => f.bench.catalog().entries[0]?.listingError).toBeNull();
    expect(f.bench.catalog().entries[0]?.listing?.at).toBe("2026-12-02T00:22:00.000Z");
    expect(listing).toHaveBeenCalledTimes(3);
    expect(f.submit).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("backs off a missing task list after failure and lets an explicit recheck retry it", async () => {
  const f = fixture();
  const listing = vi
    .spyOn(AdapterClient.prototype, "tasks")
    .mockRejectedValue(new Error("Explicit initial listing failure"));
  await expect
    .poll(() => f.bench.catalog().entries[0]?.listingError)
    .toBe("Explicit initial listing failure");
  expect(f.bench.catalog().entries[0]?.listing).toBeNull();
  for (let i = 0; i < 5; i++) {
    f.bench.catalog();
    await setImmediate();
  }
  expect(listing).toHaveBeenCalledTimes(1);
  listing.mockResolvedValue(AdapterTasksResponse.parse({ tasks: [] }));
  expect(f.bench.catalog(["fixture"]).entries[0]?.refreshing).toBe(true);
  await expect.poll(() => f.bench.catalog().entries[0]?.listingError).toBeNull();
  expect(f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(0);
  expect(listing).toHaveBeenCalledTimes(2);
  expect(f.submit).not.toHaveBeenCalled();
});

const catalogTasks = (count: number) =>
  AdapterTasksResponse.parse({
    tasks: Array.from({ length: count }, (_, index) => ({
      id: `task-${index}`,
      title: null,
      supported: true,
      reason: null,
    })),
  });

it("shares the adapter call only for overlapping previews of the same registration", async () => {
  const { bench, registry } = fixture();
  const tasks = vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(catalogTasks(1));
  const first = bench.taskList("fixture");
  const compatibility = bench.benchmarkCompatibility("fixture");
  registry.put({ ...bench.library.benchmark("fixture"), config: { version: "new" } });
  tasks.mockResolvedValue(catalogTasks(2));
  const [old, , current] = await Promise.all([first, compatibility, bench.taskList("fixture")]);
  expect(old.tasks).toHaveLength(1);
  expect(current.tasks).toHaveLength(2);
  expect(tasks).toHaveBeenCalledTimes(2);
  await bench.benchmarkCompatibility("fixture");
  expect(tasks).toHaveBeenCalledTimes(3);
});

it.each(["config", "path", "adapter"] as const)(
  "invalidates a cached task list when the registration %s changes",
  async (field) => {
    const f = fixture();
    const info = vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
    await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
    info.mockResolvedValue(catalogTasks(2));
    const old = f.bench.library.benchmark("fixture");
    f.registry.put({ ...old, [field]: field === "config" ? { version: "new" } : "/new-fixture" });
    expect(f.bench.catalog().entries[0]).toMatchObject({
      listing: null,
      listingError: null,
      refreshing: true,
    });
    await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
    expect(info).toHaveBeenCalledTimes(2);
    expect(f.submit).not.toHaveBeenCalled();
  },
);

it("keeps successful task evidence when only discovery labels change", async () => {
  const f = fixture();
  const info = vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
  const first = f.bench.catalog().entries[0]?.listing;
  f.bench.library.label("fixture", { identity: { id: "renamed", name: "New display title" } });
  const entry = f.bench.catalog().entries[0];
  expect(entry?.identity.name).toBe("New display title");
  expect(entry?.listing).toEqual(first);
  await setImmediate();
  expect(info).toHaveBeenCalledTimes(1);
});

it("refreshes a committed replacement even when its settings are unchanged, but preserves evidence on rejected writes", async () => {
  const f = fixture("asi");
  const info = vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
  const first = f.bench.catalog().entries[0]?.listing;
  const definition = f.bench.library.benchmark("fixture");
  info.mockRejectedValueOnce(new Error("Rejected replacement"));
  await expect(f.bench.library.register(definition)).rejects.toThrow("Rejected replacement");
  expect(f.bench.catalog().entries[0]?.listing).toEqual(first);
  info.mockResolvedValue(catalogTasks(2));
  await f.bench.library.register(definition);
  expect(f.bench.catalog().entries[0]?.listing).toBeNull();
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
  expect(info).toHaveBeenCalledTimes(4);
});

it("removes cached evidence through the API before a name is reused", async () => {
  const f = fixture();
  const info = vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
  const app = createApp({
    token: "fixture",
    runs: f.runs,
    bench: f.bench,
    benchmarks: f.registry,
  } as AppDeps);
  const request = () =>
    app.request("/api/v1/benchmarks/fixture", {
      method: "DELETE",
      headers: { authorization: "Bearer fixture" },
    });
  expect((await request()).status).toBe(200);
  expect((await request()).status).toBe(404);
  expect(f.bench.catalog().entries).toEqual([]);
  info.mockResolvedValue(catalogTasks(2));
  f.registry.put({ name: "fixture", path: f.source, adapter: "harbor" });
  expect(f.bench.catalog().entries[0]?.listing).toBeNull();
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
});

it("keeps a pending task check valid across discovery-label edits", async () => {
  const f = fixture();
  const result = Promise.withResolvers<AdapterTasksResponse>();
  const info = vi.spyOn(f.bench.library, "infoOf").mockImplementation(() => result.promise);
  try {
    f.bench.catalog();
    await expect.poll(() => info.mock.calls.length).toBe(1);
    f.bench.library.label("fixture", {
      identity: { id: "renamed", name: "New title during check" },
    });
    result.resolve(catalogTasks(1));
    await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
    expect(f.bench.catalog().entries[0]?.identity.name).toBe("New title during check");
    expect(info).toHaveBeenCalledTimes(1);
  } finally {
    result.resolve(catalogTasks(1));
    await setImmediate();
  }
});

it.each(["success", "failure"] as const)(
  "discards a previous configuration's late %s while the replacement is pending",
  async (result) => {
    const f = fixture();
    const old = Promise.withResolvers<AdapterTasksResponse>();
    const current = Promise.withResolvers<AdapterTasksResponse>();
    const info = vi
      .spyOn(f.bench.library, "infoOf")
      .mockImplementationOnce(() => old.promise)
      .mockImplementationOnce(() => current.promise);
    try {
      f.bench.catalog();
      await expect.poll(() => info.mock.calls.length).toBe(1);
      f.registry.put({ ...f.bench.library.benchmark("fixture"), config: { version: "new" } });
      f.bench.catalog();
      if (result === "success") old.resolve(catalogTasks(1));
      else old.reject(new Error("Old configuration failed"));
      await expect.poll(() => info.mock.calls.length).toBe(2);
      for (let i = 0; i < 3; i++) {
        expect(f.bench.catalog().entries[0]).toMatchObject({
          listing: null,
          listingError: null,
          refreshing: true,
        });
        await setImmediate();
      }
      expect(info).toHaveBeenCalledTimes(2);
      current.resolve(catalogTasks(2));
      await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
    } finally {
      old.resolve(catalogTasks(1));
      current.resolve(catalogTasks(2));
      await setImmediate();
    }
  },
);

it("skips obsolete queued task checks before invoking their adapter", async () => {
  const f = fixture();
  f.registry.put({ name: "queued", path: f.source, adapter: "harbor", config: { version: "old" } });
  const first = Promise.withResolvers<AdapterTasksResponse>();
  const info = vi
    .spyOn(f.bench.library, "infoOf")
    .mockImplementation((b) =>
      b.name === "fixture" ? first.promise : Promise.resolve(catalogTasks(2)),
    );
  try {
    f.bench.catalog();
    await expect.poll(() => info.mock.calls.length).toBe(1);
    f.registry.put({ ...f.bench.library.benchmark("queued"), config: { version: "new" } });
    f.bench.catalog();
    first.resolve(catalogTasks(1));
    await expect
      .poll(
        () =>
          f.bench.catalog().entries.find((e) => e.benchmark.name === "queued")?.listing?.coverage
            .total,
      )
      .toBe(2);
    expect(info.mock.calls.map(([b]) => [b.name, b.config.version])).toEqual([
      ["fixture", undefined],
      ["queued", "new"],
    ]);
  } finally {
    first.resolve(catalogTasks(1));
    await setImmediate();
  }
});

it("does not replace current catalog data with a calibration's obsolete discovery result", async () => {
  const f = fixture();
  const first = Promise.withResolvers<AdapterTasksResponse>();
  vi.spyOn(f.bench.library, "infoOf")
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue(catalogTasks(2));
  const submit = vi.spyOn(f.bench, "submit").mockResolvedValue(f.job);
  const calibration = f.bench.calibrate({ benchmark: "fixture", sample: 1 });
  const checked = expect(calibration).rejects.toThrow(/registration changed/i);
  try {
    f.registry.put({ ...f.bench.library.benchmark("fixture"), config: { version: "new" } });
    await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
    first.resolve(catalogTasks(1));
    await checked;
    expect(f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(2);
    expect(submit).not.toHaveBeenCalled();
  } finally {
    first.resolve(catalogTasks(1));
    await calibration.catch(() => undefined);
  }
});

it.each([7, 10_002])(
  "selects matching calibration evidence from %i jobs before limiting reports",
  async (count) => {
    const f = fixture();
    vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
    const current = f.bench.library.benchmark("fixture");
    f.store.tx(() => {
      for (let i = 0; i < count; i++) {
        f.store.putJob(
          BenchJob.parse({
            ...f.job,
            id: `check-${i}`,
            state: "done",
            endedAt: at,
            createdAt: new Date(Date.parse("2026-12-02T00:00:00Z") + i * 1000).toISOString(),
            benchmarkSnapshot: i ? { ...current, config: { old: "yes" } } : current,
            spec: { ...f.job.spec, calibration: { rescore: false } },
            rescore: { state: "done" },
          }),
        );
      }
    });
    const entry = f.bench.catalog().entries[0];
    expect(entry?.calibrations.map((c) => c.job)).toEqual(["check-0"]);
    expect(entry?.setupEvidence).toEqual({ matchingJobs: 1, otherJobs: count - 1, unknownJobs: 0 });
    expect(entry?.jobs).toBe(count);
    expect(f.store.listJobs(-1)).toHaveLength(count);
    await setImmediate();
  },
);

it("scores only the newest matching Job per catalog configuration and retains earlier evidence", async () => {
  const f = fixture();
  vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
  const current = f.bench.library.benchmark("fixture");
  const method = { name: "solver", agent: "codex", auth: "fixture" };
  const add = (id: string, model: string, path = current.path) => {
    const job = BenchJob.parse({
      ...f.job,
      id,
      benchmarkSnapshot: { ...current, path },
      spec: { ...f.job.spec, methods: [{ ...method, model }] },
    });
    f.store.putJob(job);
  };
  add("a", "base");
  add("b", "other");
  add("c", "base");
  add("d", "base", "/different/registration");
  f.store.putTrial({
    ...f.trial,
    id: "a.1",
    jobId: "a",
    method: method.name,
    state: "done",
    endedAt: at,
    outcome: {
      execution: "succeeded",
      evaluation: "valid",
      score: 1,
      maxScore: 1,
      cleanup: "done",
      issues: [],
      review: null,
    },
  });
  const read = vi.spyOn(f.store, "historySummaries");
  const entry = f.bench.catalog().entries[0];
  expect(read.mock.calls.map(([jobs]) => jobs.map((j) => j.id))).toEqual([["c", "b"]]);
  expect(entry?.methods).toMatchObject([
    { model: "base", jobs: 2, latest: { job: "c", summary: { trials: 0 } } },
    { model: "other", jobs: 1, latest: { job: "b" } },
  ]);
  expect(f.bench.compatibility().rows[0]?.cells.codex).toMatchObject({
    job: "a",
    trials: 1,
    valid: 1,
  });
  f.store.deleteJob("c");
  expect(f.bench.catalog().entries[0]?.methods[1]).toMatchObject({
    model: "base",
    jobs: 1,
    latest: { job: "a", summary: { valid: 1 } },
  });
  await setImmediate();
});

it("keeps content pins out of catalog reads without mixing evidence across digests", async () => {
  const f = fixture();
  const current = f.bench.library.benchmark("fixture");
  const digest = `sha256:${"a".repeat(64)}`;
  const pin = { digest, path: "/fixture/task" };
  const content = { digest, shared: [pin], tasks: { [task]: pin } };
  vi.spyOn(f.bench.library, "infoOf").mockResolvedValue({
    ...catalogTasks(1),
    benchmarkContent: content,
  });
  const calibration = BenchJob.parse({
    ...f.job,
    id: "current",
    state: "done",
    endedAt: at,
    benchmarkSnapshot: current,
    benchmarkContent: content,
    spec: { ...f.job.spec, calibration: { noOracle: [task], rescore: false } },
    rescore: { state: "done" },
  });
  f.store.putJob(calibration);
  f.store.putJob({
    ...calibration,
    id: "changed",
    benchmarkContent: { ...content, digest: `sha256:${"b".repeat(64)}` },
  });
  f.store.putJob({ ...calibration, id: "unchecked", benchmarkContentIssue: "unreadable" });
  const rows = f.store.benchmarkJobs(["fixture"]);
  expect(rows.find((job) => job.id === "current")?.benchmarkContent).toEqual({ digest });
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.total).toBe(1);
  const entry = f.bench.catalog().entries[0];
  expect(entry?.setupEvidence).toEqual({ matchingJobs: 1, otherJobs: 2, unknownJobs: 0 });
  expect(entry?.calibrations).toMatchObject([{ job: calibration.id, tasks: [task] }]);
  expect(f.store.getJob(calibration.id)).toEqual(calibration);
  expect(f.submit).not.toHaveBeenCalled();
});

it("keeps catalog and compatibility evidence when newer jobs belong to other benchmarks", async () => {
  const f = fixture();
  vi.spyOn(f.bench.library, "infoOf").mockResolvedValue(catalogTasks(1));
  const current = f.bench.library.benchmark("fixture");
  const calibration = BenchJob.parse({
    ...f.job,
    id: "older-check",
    state: "done",
    endedAt: at,
    benchmarkSnapshot: current,
    spec: { ...f.job.spec, calibration: { rescore: false } },
    rescore: { state: "done" },
  });
  const evaluation = BenchJob.parse({
    ...f.job,
    id: "older-agent",
    state: "done",
    endedAt: at,
    benchmarkSnapshot: current,
    spec: { ...f.job.spec, methods: [{ name: "agent", agent: "codex", auth: "fixture" }] },
  });
  f.store.putJob(calibration);
  f.store.putJob(evaluation);
  f.store.putTrial(
    Trial.parse({
      ...f.trial,
      id: `${evaluation.id}.1`,
      jobId: evaluation.id,
      method: "agent",
      state: "done",
      endedAt: at,
      outcome: {
        execution: "succeeded",
        evaluation: "valid",
        score: 1,
        maxScore: 1,
        cleanup: "done",
        issues: [],
      },
    }),
  );
  f.store.tx(() => {
    for (let i = 0; i < 10_001; i++)
      f.store.putJob({
        ...f.job,
        id: `unrelated-${i}`,
        spec: { ...f.job.spec, benchmark: "another-benchmark" },
        state: "done",
        createdAt: "2026-12-02T00:00:00Z",
        endedAt: "2026-12-02T00:00:00Z",
      });
  });
  const entry = f.bench.catalog().entries[0];
  expect(entry?.jobs).toBe(2);
  expect(entry?.setupEvidence).toEqual({ matchingJobs: 2, otherJobs: 0, unknownJobs: 0 });
  expect(entry?.calibrations.map((c) => c.job)).toEqual([calibration.id]);
  expect(entry?.methods).toMatchObject([
    { jobs: 1, latest: { job: evaluation.id, summary: { valid: 1 } } },
  ]);
  expect(f.bench.compatibility().rows[0]?.cells.codex).toMatchObject({
    valid: 1,
    trials: 1,
    job: evaluation.id,
  });
  expect(f.submit).not.toHaveBeenCalled();
  await setImmediate();
});

it("creates a Run with a bounded display name and the full task ID", async () => {
  const f = fixture();
  const taskId = `task:${"place the selected item in the designated compartment ".repeat(12).trim()}`;
  vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: [{ id: taskId, title: null, supported: true, reason: null }],
    }),
  );
  const solve = vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
    spec: { backend: "process", command: ["true"] },
    issues: [],
  });
  const job = await f.bench.submit({
    benchmark: "fixture",
    methods: [{ name: "empty", agent: "empty" }],
  });
  await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("solving");
  expect(solve.mock.calls[0]?.[0].task).toBe(taskId);
  expect(f.store.trials(job.id)[0]?.task).toBe(taskId);
  const spec = f.store.getRun("submitted")?.spec;
  expect(spec?.name).toHaveLength(512);
  expect(spec?.name).toMatch(/… · empty · solve$/);
  expect(spec?.params.task).toBe(taskId);
});

it("uses the registered Agent for auth tests and rejects unknown names", async () => {
  const f = fixture();
  f.auth.put({ name: "test", harness: "dsh", kind: "api-key", secret: "test-key" });
  f.submit.mockRejectedValueOnce(new Error("stop before launch"));
  await expect(f.runs.testAuth("test")).rejects.toThrow("stop before launch");
  expect(f.submit.mock.calls[0]?.[0]).toMatchObject({
    auth: "test",
    command: ["dsh", "headless", expect.stringContaining("ORBIT_AUTH")],
  });
  f.auth.put({ name: "bad", harness: "other-agent", kind: "api-key", secret: "test-key" });
  await expect(f.runs.testAuth("bad")).rejects.toThrow("unknown Agent");
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("freezes dataset versions and rejects changed benchmark settings on replay", async () => {
  const f = fixture();
  const datasets = f.bench.library.datasets;
  const record = (version: string) =>
    datasets.record({ name: "data", path: f.source }, version, {
      ref: "data",
      catalog: true,
      version,
      resources: {},
      pulledAt: at,
      run: "r1",
    });
  record("v1");
  vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: [{ id: task, title: null, supported: true, reason: null }],
    }),
  );
  vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
    spec: { backend: "process", command: ["true"] },
    issues: [],
  });
  const job = await f.bench.submit(f.job.spec);
  await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("solving");
  const exported = () => {
    const [current] = f.bench.experimentConfig([job.id]).jobs;
    if (!current) throw new Error("missing job");
    return current;
  };
  record("v2");
  expect(exported().datasets[0]?.version).toBe("v1");
  datasets.remove("data");
  expect(exported().datasets[0]?.version).toBe("v1");
  const { rerun } = exported();
  f.registry.put({
    name: "fixture",
    path: f.source,
    adapter: "harbor",
    config: { judgeModel: "changed" },
  });
  await expect(f.bench.submit(rerun)).rejects.toThrow("environment changed");
});

it("checks opted-in seed submissions before creating jobs or trials", async () => {
  const f = fixture();
  const executable = join(f.home, "preflight.cjs");
  const requests = join(f.home, "preflight.jsonl");
  write(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
const req = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(req) + "\\n");
if (req.op === "tasks") {
  console.log(JSON.stringify({
    tasks: [{ id: ${JSON.stringify(task)}, title: null, supported: true, reason: null }],
    validateSeedSubmission: true
  }));
} else if (req.op === "validate-seed-submission") {
  if (req.seedSubmission.seeds > 1) {
    console.error("only one scene is available");
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true }));
} else {
  console.log(JSON.stringify({ spec: { backend: "process", command: ["true"] } }));
}
`,
  );
  chmodSync(executable, 0o755);
  f.registry.put({ name: "fixture", path: f.source, adapter: executable });
  const spec = {
    benchmark: "fixture",
    methods: [{ name: "empty", agent: "empty" }],
    options: { sceneSeeds: "[100001]" },
  };

  await expect(f.bench.submit({ ...spec, seeds: 2 })).rejects.toThrow(
    "only one scene is available",
  );
  expect(f.store.listJobs()).toEqual([]);
  expect(f.store.openTrials()).toEqual([]);
  expect(f.submit).not.toHaveBeenCalled();
  const rejected = readFileSync(requests, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rejected.map((r) => r.op)).toEqual(["tasks", "validate-seed-submission"]);
  expect(rejected[1]?.seedSubmission).toEqual({ tasks: [task], seeds: 2, options: spec.options });

  const job = await f.bench.submit(spec);
  await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("solving");
  expect(f.store.trials(job.id)).toHaveLength(1);
});

it("adopts a live solve submitted before a restart instead of solving the trial twice", async () => {
  const f = fixture();
  f.store.putJob(f.job);
  f.store.putTrial(f.trial);
  const live = Run.parse({
    ...f.run,
    id: "unlinked",
    state: "running",
    endedAt: null,
    cleanup: "pending",
    spec: {
      ...f.run.spec,
      group: `bench-${f.job.id}`,
      tags: { job: f.job.id, trial: f.trial.id, phase: "solve" },
    },
  });
  f.store.putRun(live);
  const solve = vi.spyOn(AdapterClient.prototype, "solve");
  await f.bench.enforceCalibrationBudgets();
  f.bench.start();
  await expect.poll(() => f.store.getTrial(f.trial.id)?.solveRunId).toBe("unlinked");
  expect(f.store.getTrial(f.trial.id)?.state).toBe("solving");
  expect(f.submit).not.toHaveBeenCalled();
  expect(solve).not.toHaveBeenCalled();
});

it("retains registration settings through removal, restart and saved-output rescoring", async () => {
  const f = fixture();
  const executable = join(f.home, "adapter.cjs");
  const requests = join(f.home, "requests.jsonl");
  write(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
let input = "";
process.stdin.on("data", c => input += c);
process.stdin.on("end", () => {
  const req = JSON.parse(input), say = value => console.log(JSON.stringify(value));
  fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(req) + "\\n");
  if (req.op === "tasks") return say({
    tasks: [{ id: ${JSON.stringify(task)}, title: "Fixture", supported: true, reason: null }],
    capabilities: { kind: "browser", methods: ["empty", "cli"], requires: ["gui"], conditions: { actionSet: req.benchmark.config.actionSet }, scoreKind: "binary", rescore: "evidence" }
  });
  if (req.op === "score") return say({ score: req.benchmark.config.actionSet === "coord" ? 1 : 0 });
  say({ spec: { backend: "process", command: ["echo", req.benchmark.config.actionSet] } });
});
`,
  );
  chmodSync(executable, 0o755);
  f.registry.put({
    name: "fixture",
    path: f.source,
    adapter: executable,
    config: { actionSet: "coord" },
  });
  await expect(
    f.bench.submit({ benchmark: "fixture", methods: [{ name: "bad", agent: "oracle" }] }),
  ).rejects.toThrow("does not support oracle");
  await expect(
    f.bench.submit({
      benchmark: "fixture",
      methods: [{ name: "c", agent: "opencode", auth: "p" }],
    }),
  ).rejects.toThrow("needs Agent capabilities gui, which opencode does not declare");
  expect(f.store.listJobs()).toHaveLength(0);
  const submitted = await f.bench.submit({
    benchmark: "fixture",
    methods: [{ name: "empty", agent: "empty" }],
  });
  await expect.poll(() => f.submit.mock.calls.length).toBe(1);
  await expect.poll(() => f.store.trials(submitted.id)[0]?.state).toBe("solving");
  expect(submitted.capabilities?.conditions).toEqual({ actionSet: "coord" });
  if (!submitted.benchmarkSnapshot) throw new Error("missing snapshot");
  submitted.benchmarkSnapshot.config.actionSet = "caller mutation";
  expect(f.store.getJob(submitted.id)?.benchmarkSnapshot?.config.actionSet).toBe("coord");
  f.registry.put({
    name: "fixture",
    path: f.source,
    adapter: executable,
    config: { actionSet: "bid" },
  });
  f.registry.remove("fixture");
  const trial = f.store.trials(submitted.id)[0];
  const solve = trial?.solveRunId ? f.store.getRun(trial.solveRunId) : null;
  if (!trial || !solve) throw new Error("missing solve");
  f.store.putRun({
    ...solve,
    state: "succeeded",
    cleanup: "done",
    exitCode: 0,
    startedAt: at,
    endedAt: at,
  });
  mkdirSync(f.runs.dirs(solve.id).output, { recursive: true });
  f.store.close();
  stores.splice(stores.indexOf(f.store), 1);

  const store = new Store(f.paths.db);
  stores.push(store);
  const runs = new RunService({ store, paths: f.paths, probe: vi.fn() });
  runs.observeEvaluation = vi.fn();
  let count = 0;
  vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const queued = Run.parse({
      ...f.run,
      id: `verify-${++count}`,
      spec,
      state: "queued",
      startedAt: null,
    });
    store.putRun(queued);
    options?.onAccepted?.(queued);
    return queued;
  });
  const bench = new BenchService({
    store,
    runs,
    paths: f.paths,
    registry: new BenchmarkRegistry(f.paths.benchmarks),
  });
  bench.start();
  const finishVerification = async () => {
    await expect.poll(() => store.getTrial(trial.id)?.state).toBe("verifying");
    const id = store.getTrial(trial.id)?.verifyRunId;
    const verify = id ? store.getRun(id) : null;
    if (!verify) throw new Error("missing verifier");
    expect(verify.spec.command).toEqual(["echo", "coord"]);
    const complete = {
      ...verify,
      state: "succeeded" as const,
      cleanup: "done" as const,
      exitCode: 0,
      startedAt: at,
      endedAt: at,
    };
    store.putRun(complete);
    runs.emit("change", { run: complete });
    await expect.poll(() => store.getTrial(trial.id)?.state).toBe("done");
    expect(store.getTrial(trial.id)?.outcome?.score).toBe(1);
  };
  await finishVerification();
  await expect.poll(() => store.getJob(submitted.id)?.state).toBe("done");
  bench.rescore(submitted.id);
  await finishVerification();
  expect(store.getTrial(trial.id)?.history).toHaveLength(1);
  expect(runs.observeEvaluation).toHaveBeenCalledExactlyOnceWith(solve.id, true);
  const recorded = readFileSync(requests, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(
    recorded.filter((r) => r.op !== "tasks").map((r) => [r.op, r.benchmark.config.actionSet]),
  ).toEqual([
    ["solve", "coord"],
    ["verify", "coord"],
    ["score", "coord"],
    ["verify", "coord"],
    ["score", "coord"],
  ]);
});

function retryFixture(runner: boolean) {
  const f = fixture();
  const verify = Run.parse({
    ...f.run,
    id: "verify",
    spec: { ...f.run.spec, tags: { bench: "fixture" } },
  });
  f.store.putJob(f.job);
  f.store.putRun(f.run);
  if (!runner) f.store.putRun(verify);
  const verification = runner
    ? ({ by: "runner", environment: "shared" } as const)
    : ({ by: "orbit", environment: "separate" } as const);
  f.store.putTrial({
    ...f.trial,
    state: runner ? "solving" : "verifying",
    solveRunId: f.run.id,
    verifyRunId: runner ? null : verify.id,
    verification,
  });
  const score = vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
    score: null,
    maxScore: 1,
    issues: ["verifier timeout"],
    failure: "scorer_error",
    invalid: true,
  });
  const spec = { backend: "process", command: ["true"] };
  vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
    spec,
    verification: verification.by === "runner" ? verification : undefined,
    issues: [],
  });
  vi.spyOn(AdapterClient.prototype, "verify").mockResolvedValue({ spec, issues: [] });
  const current = () => f.store.getTrial(f.trial.id);
  const complete = () => {
    const run = f.store.getRun("submitted");
    if (!run) throw new Error("no retry submitted");
    const finished = {
      ...run,
      state: "succeeded" as const,
      startedAt: at,
      endedAt: at,
      cleanup: "done" as const,
    };
    f.store.putRun(finished);
    f.runs.emit("change", { run: finished });
  };
  return { ...f, current, score, verify, complete };
}

it.each([false, true])(
  "keeps the original score failure and bounds retries (runner %s)",
  async (runner) => {
    vi.stubEnv("ORBIT_BENCH_SCORER_RETRIES", "1");
    const f = retryFixture(runner);
    f.bench.start();
    await expect.poll(() => f.current()?.[runner ? "solveRunId" : "verifyRunId"]).toBe("submitted");
    const trial = f.current();
    expect(trial?.solveRunId).toBe(runner ? "submitted" : f.run.id);
    if (runner) {
      expect(trial?.priorAttempts).toMatchObject([
        { solveRunId: f.run.id, outcome: { failure: "scorer_error" } },
      ]);
    } else {
      expect(trial?.history).toMatchObject([
        { verifyRunId: f.verify.id, automaticRetry: true, outcome: { failure: "scorer_error" } },
      ]);
    }
    expect(f.store.getJob(f.job.id)?.state).toBe("running");
    f.complete();
    await expect.poll(() => f.current()?.state).toBe("done");
    expect(f.current()?.outcome).toMatchObject({ evaluation: "invalid", failure: "scorer_error" });
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.score).toHaveBeenCalledTimes(2);
  },
);

it("delays the retry until cleanup and publishes a valid zero without further retries", async () => {
  vi.stubEnv("ORBIT_BENCH_SCORER_RETRIES", "2");
  const f = retryFixture(false);
  f.store.putRun({ ...f.verify, cleanup: "pending" });
  f.bench.start();
  await setImmediate();
  expect(f.score).not.toHaveBeenCalled();
  expect(f.submit).not.toHaveBeenCalled();
  f.store.putRun(f.verify);
  f.runs.emit("change", { run: f.verify });
  await expect.poll(() => f.current()?.verifyRunId).toBe("submitted");
  const detail = BenchJobDetail.parse({ job: f.job, trials: [f.current()], summary: [] });
  expect(formatJob(detail)).toContain("retried automatically");
  f.score.mockResolvedValue({ score: 0, maxScore: 1, issues: [], invalid: false });
  f.complete();
  await expect.poll(() => f.current()?.outcome).toMatchObject({ evaluation: "valid", score: 0 });
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("cancels an in-flight automatic verifier retry with its job", async () => {
  vi.stubEnv("ORBIT_BENCH_SCORER_RETRIES", "2");
  const f = retryFixture(false);
  f.bench.start();
  await expect.poll(() => f.current()?.verifyRunId).toBe("submitted");
  const cancel = vi.spyOn(f.runs, "cancel").mockImplementation(async (id) => {
    const run = f.store.getRun(id);
    if (!run) throw new Error("missing verifier");
    const requested = { ...run, stopRequested: "cancel" as const };
    f.store.putRun(requested);
    return requested;
  });
  await f.bench.cancel(f.job.id);
  await setImmediate();
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledWith("submitted");
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it.each([undefined, "3", "yes"])("leaves retries disabled with setting %s", async (value) => {
  vi.stubEnv("ORBIT_BENCH_SCORER_RETRIES", value);
  const f = retryFixture(false);
  f.bench.start();
  await expect.poll(() => f.current()?.state).toBe("done");
  expect(f.current()?.history).toEqual([]);
  expect(f.submit).not.toHaveBeenCalled();
});

it.each(["infra", "agent_install"] as const)("does not retry %s failures", async (failure) => {
  vi.stubEnv("ORBIT_BENCH_SCORER_RETRIES", "2");
  const f = retryFixture(false);
  f.score.mockResolvedValue({ score: null, maxScore: 1, issues: [], invalid: true, failure });
  f.bench.start();
  await expect.poll(() => f.current()?.state).toBe("done");
  expect(f.current()?.outcome?.failure).toBe(failure);
  expect(f.submit).not.toHaveBeenCalled();
});

it("observes a valid zero-score trial once after cleanup commits while other trials remain open", async () => {
  const f = fixture();
  f.runs.observeEvaluation = vi.fn();
  const verify = Run.parse({
    ...f.run,
    id: "verify",
    spec: { ...f.run.spec, tags: { bench: "fixture" } },
    cleanup: "pending",
  });
  f.store.putJob(f.job);
  f.store.putRun(f.run);
  f.store.putRun(verify);
  f.store.putTrial({
    ...f.trial,
    state: "verifying",
    solveRunId: f.run.id,
    verifyRunId: verify.id,
  });
  f.store.putRun({ ...f.run, id: "second", state: "running" });
  f.store.putTrial({ ...f.trial, id: "job.2", state: "solving", solveRunId: "second" });
  vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
    score: 0,
    maxScore: 1,
    invalid: false,
    issues: [],
  });
  f.bench.start();
  const outcome = () => f.store.getTrial(f.trial.id)?.outcome;
  await expect.poll(outcome).toMatchObject({ evaluation: "valid", score: 0, cleanup: "pending" });
  expect(f.runs.observeEvaluation).not.toHaveBeenCalled();
  const cleaned = { ...verify, cleanup: "done" as const };
  f.store.tx(() => {
    f.store.putRun(cleaned);
    f.runs.emit("change", { run: cleaned });
    expect(outcome()?.cleanup).toBe("done");
    expect(f.runs.observeEvaluation).not.toHaveBeenCalled();
  });
  expect(f.runs.observeEvaluation).toHaveBeenCalledExactlyOnceWith(f.run.id, true);
  await setImmediate();
  f.runs.emit("change", { run: cleaned });
  expect(f.runs.observeEvaluation).toHaveBeenCalledTimes(1);
  expect(f.store.hasOpenTrials(f.job.id)).toBe(true);
});

it("finishes a job only after its last open trial without loading all its trials", async () => {
  const f = fixture();
  f.runs.observeEvaluation = vi.fn();
  f.store.putJob(f.job);
  f.store.putRun({ ...f.run, state: "cancelled" });
  const second = Run.parse({
    ...f.run,
    id: "second",
    state: "running",
    spec: { ...f.run.spec, tags: { bench: "fixture" } },
  });
  f.store.putRun(second);
  f.store.putTrial({ ...f.trial, state: "solving", solveRunId: f.run.id });
  f.store.putTrial({ ...f.trial, id: "job.2", state: "solving", solveRunId: second.id });
  const trials = vi.spyOn(f.store, "trials");
  expect(f.store.hasOpenTrials("missing")).toBe(false);
  expect(f.store.hasOpenTrials(f.job.id)).toBe(true);
  f.bench.start();
  await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
  expect(f.store.getJob(f.job.id)?.state).toBe("running");
  // Finishing a trial while others are open reads no trial list.
  expect(trials).not.toHaveBeenCalled();
  f.store.putTrial({ ...f.trial, id: "other.1", jobId: "other" });
  const cancelled = { ...second, state: "cancelled" as const };
  f.store.putRun(cancelled);
  f.runs.emit("change", { run: cancelled });
  await expect.poll(() => f.store.getJob(f.job.id)?.state).toBe("done");
  expect(f.store.hasOpenTrials(f.job.id)).toBe(false);
  expect(f.store.hasOpenTrials("other")).toBe(true);
  // Only the job's last finish reads its trials, once, to write the report revision.
  expect(trials).toHaveBeenCalledTimes(1);
  expect(trials).toHaveBeenCalledWith(f.job.id);
  expect(f.store.reports(f.job.id).map((r) => r.reason)).toEqual(["finished"]);
  expect(f.runs.observeEvaluation).not.toHaveBeenCalled();
});

it("lists jobs with one trial aggregate query and the same counts and task-weighted metrics", () => {
  const f = fixture();
  for (let j = 0; j < 3; j++) {
    const job = BenchJob.parse({
      ...f.job,
      id: `job-${j}`,
      metrics: [MetricSpec.parse({ name: "quality", label: "Quality" })],
      spec: {
        ...f.job.spec,
        methods: ["empty", "other", "no-trials"].map((name) => ({ name, agent: "empty" })),
      },
    });
    f.store.putJob(job);
    if (j === 0) continue;
    for (let i = 0; i < 24; i++) {
      const outcome =
        i % 5 === 0
          ? null
          : Outcome.parse({
              execution: "succeeded",
              evaluation: i % 7 === 0 ? "invalid" : i % 11 === 0 ? "unknown" : "valid",
              score: i % 3 === 0 ? null : i,
              maxScore: i % 4 === 0 ? 0 : 24,
              metrics: i % 3 === 0 ? undefined : { quality: i / 2, score: -999, undeclared: 10 },
              issues: [],
              cleanup: "done",
            });
      f.store.putTrial({
        ...f.trial,
        id: `${job.id}.${String(i).padStart(2, "0")}`,
        jobId: job.id,
        task: `task-${i % 3}`,
        method: i % 2 ? "empty" : "other",
        seed: i,
        sampleRef: undefined,
        state: outcome ? "done" : i % 2 ? "solving" : "verifying",
        outcome,
        history: outcome
          ? [{ verifyRunId: null, endedAt: at, outcome: { ...outcome, score: 999 } }]
          : [],
      });
    }
  }
  const expected = f.store.listJobs(2).map((job) => ({
    ...job,
    summary: summarize(
      job.spec.methods.map((m) => m.name),
      f.store.trials(job.id),
      job.metrics,
    ),
  }));
  const queries = vi.spyOn(f.store.db, "prepare");
  const parse = vi.spyOn(Trial, "parse");
  expect(f.bench.jobs(2)).toEqual({
    jobs: expected,
    next: { createdAt: expected[1]?.createdAt, id: expected[1]?.id },
  });
  expect(queries).toHaveBeenCalledTimes(2);
  expect(parse).not.toHaveBeenCalled();
  expect(f.bench.jobs(3).jobs[2]?.summary).toEqual(
    ["empty", "other", "no-trials"].map((method) => ({
      method,
      trials: 0,
      valid: 0,
      invalid: 0,
      unknown: 0,
      pending: 0,
      metrics: { score: null, quality: null },
    })),
  );
  expect(f.bench.jobs(0)).toEqual({ jobs: [], next: null });
});

it.each(["solving", "verifying"] as const)(
  "does not repeat cancellation when %s run changes synchronously notify bench",
  async (state) => {
    const f = fixture();
    const active = Run.parse({
      ...f.run,
      id: "active",
      state: "running",
      exitCode: null,
      cleanup: "pending",
      endedAt: null,
      spec: { ...f.run.spec, tags: { bench: "fixture" } },
    });
    f.store.putJob(f.job);
    f.store.putRun(f.run);
    f.store.putRun(active);
    f.store.putTrial({
      ...f.trial,
      state,
      solveRunId: state === "solving" ? active.id : f.run.id,
      verifyRunId: state === "verifying" ? active.id : null,
    });
    let notifications = 0;
    const cancel = vi.spyOn(f.runs, "cancel").mockImplementation(async (id) => {
      const run = f.store.getRun(id);
      if (!run) throw new Error("missing fixture run");
      const requested = { ...run, stopRequested: "cancel" as const };
      f.store.putRun(requested);
      // Bound the explicit fake so a regression fails without starving the test runner.
      if (++notifications <= 3) f.runs.emit("change", { run: requested });
      return requested;
    });
    await f.bench.cancel(f.job.id);
    await setImmediate();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.store.getTrial(f.trial.id)?.state).toBe(state);

    const stopped = {
      ...active,
      state: "cancelled" as const,
      cleanup: "done" as const,
      stopRequested: "cancel" as const,
      exitCode: 143,
      endedAt: at,
    };
    f.store.putRun(stopped);
    f.runs.emit("change", { run: stopped });
    await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it("keeps interleaved Trial plans hot and evicts the least recently used Job", () => {
  const { store, job } = fixture();
  const plans = Array.from({ length: 17 }, (_, i) => ({
    ...job,
    id: `job-${i}`,
    folder: `folder-${i}`,
  }));
  for (const plan of plans) store.putJob(plan);
  const first = store.trialJob("job-0");
  const second = store.trialJob("job-1");
  for (const { id } of plans.slice(2, 16)) store.trialJob(id);
  expect(store.trialJob("job-0")).toBe(first);
  const last = store.trialJob("job-16");
  expect(store.trialJob("job-1")).not.toBe(second);
  expect(store.trialJob("job-0")).toBe(first);
  store.putJob({ ...job, id: "job-0", folder: "moved" });
  expect(store.jobFolder("job-0")).toBe("moved");
  expect(store.trialJob("job-0")).not.toBe(first);
  expect(store.trialJob("job-16")).toBe(last);
  store.deleteJob("job-0");
  expect(store.trialJob("job-0")).toBeNull();
  expect(store.trialJob("job-16")).toBe(last);
});

it("keeps one large Trial plan without retaining other plans beyond the size budget", () => {
  const { store, job } = fixture();
  store.putJob(job);
  const small = store.trialJob(job.id);
  store.putJob({
    ...job,
    id: "large",
    spec: { ...job.spec, options: { body: "a".repeat(4 * 1024 ** 2) } },
  });
  const large = store.trialJob("large");
  expect(store.trialJob("large")).toBe(large);
  expect(store.trialJob(job.id)).not.toBe(small);
  expect(store.trialJob("large")).not.toBe(large);
});

it("shares a frozen Trial plan only while it is the latest committed Job", () => {
  const { store, job, trial, paths } = fixture();
  store.putJob(job);
  const plan = store.trialJob(job.id);
  expect(plan).toEqual(job);
  expect(plan).toBe(store.trialJob(job.id));
  expect(() => plan?.spec.methods.push({ name: "extra", agent: "empty" })).toThrow();
  const method = plan?.spec.methods[0];
  if (!method) throw new Error("Missing method");
  expect(() => {
    method.name = "mutated";
  }).toThrow();
  store.putTrial(trial);
  expect(store.trialJob(job.id)).toBe(plan);
  const reader = new Store(paths.db, { readOnly: true });
  try {
    expect(reader.trialJob(job.id)?.folder).toBe("");
    expect(() =>
      store.tx(() => {
        store.putJob({ ...job, folder: "temporary" });
        expect(store.trialJob(job.id)?.folder).toBe("temporary");
        expect(store.jobFolder(job.id)).toBe("temporary");
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    expect(store.trialJob(job.id)).toEqual(job);
    const editable = store.getJob(job.id);
    if (!editable) throw new Error("Missing Job");
    editable.folder = "new";
    expect(store.trialJob(job.id)?.folder).toBe("");
    store.putJob(editable);
    expect(store.trialJob(job.id)?.folder).toBe("new");
    expect(reader.trialJob(job.id)?.folder).toBe("new");
    store.deleteJob(job.id);
    expect(store.trialJob(job.id)).toBeNull();
    expect(store.jobFolder(job.id)).toBeNull();
    expect(reader.trialJob(job.id)).toBeNull();
  } finally {
    reader.close();
  }
});

it("keeps the event loop responsive and reads a bounded number of full plans during bulk cancellation", async () => {
  const f = fixture();
  const tasks = Array.from({ length: 192 }, (_, i) => `task-${i}`);
  const job = { ...f.job, spec: { ...f.job.spec, tasks } };
  f.store.tx(() => {
    f.store.putJob(job);
    for (const task of tasks) f.store.putTrial({ ...f.trial, task, id: `trial-${task}` });
  });
  const loads = vi.spyOn(f.store, "getJob");
  const poll = setImmediate().then(() => f.store.hasOpenTrials(job.id));
  await f.bench.cancel(job.id);
  expect(await poll).toBe(true);
  await expect.poll(() => f.store.hasOpenTrials(job.id)).toBe(false);
  expect(loads.mock.calls.length).toBeLessThan(12);
  expect(f.store.trials(job.id)).toHaveLength(tasks.length);
  expect(f.store.trials(job.id).every((t) => t.outcome?.evaluation === "unknown")).toBe(true);
});

it("ignores ordinary run events before looking up trials, retaining tags and legacy groups", () => {
  const f = fixture();
  const lookup = vi.spyOn(f.store, "trialIdsByRun");
  const decode = vi.spyOn(f.store, "trialsByRun");
  for (let i = 0; i < 50; i++) f.runs.emit("change", { run: f.run });
  expect(lookup).not.toHaveBeenCalled();
  for (const spec of [
    { ...f.run.spec, tags: { bench: "fixture" } },
    { ...f.run.spec, group: "bench-legacy" },
  ])
    f.runs.emit("change", { run: { ...f.run, spec } });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(decode).not.toHaveBeenCalled();
});

it("keeps floating-point metric accumulation identical to job details", () => {
  const f = fixture();
  const job = BenchJob.parse({ ...f.job, metrics: [{ name: "quality", label: "Quality" }] });
  f.store.putJob(job);
  for (const [i, value] of [1e16, 1, -1e16, 0.12345678901234566, 0.23456789012345677].entries()) {
    f.store.putTrial({
      ...f.trial,
      id: `job.${i}`,
      state: "done",
      outcome: Outcome.parse({
        execution: "succeeded",
        evaluation: "valid",
        score: value,
        maxScore: 100,
        metrics: { quality: value },
        issues: [],
        cleanup: "done",
      }),
    });
  }
  expect(f.bench.jobs().jobs[0]?.summary).toEqual(f.bench.job(job.id).summary);
});

it.each([false, true])(
  "cancels all runs and returns before background scoring (failure: %s)",
  async (fail) => {
    const f = fixture();
    f.store.putJob(f.job);
    f.store.putRun(f.run);
    f.store.putRun({ ...f.run, id: "verify" });
    f.store.putRun({ ...f.run, id: "active", state: "running" });
    f.store.putTrial({
      ...f.trial,
      state: "verifying",
      solveRunId: f.run.id,
      verifyRunId: "verify",
    });
    f.store.putTrial({ ...f.trial, id: "job.2", state: "solving", solveRunId: "active" });
    f.store.putTrial({ ...f.trial, id: "job.3" });
    const cancel = vi.spyOn(f.runs, "cancel").mockImplementation(async (id) => {
      const run = f.store.getRun(id);
      if (!run) throw new Error("missing fixture run");
      const result = id === "active" ? { ...run, state: "cancelled" as const } : run;
      f.store.putRun(result);
      return result;
    });
    const gate = Promise.withResolvers<void>();
    const score = vi.spyOn(AdapterClient.prototype, "score").mockImplementation(async () => {
      expect(cancel.mock.calls.map(([id]) => id)).toEqual(["verify", "active"]);
      await gate.promise;
      if (fail) throw new Error("fixture scoring failed");
      return { score: 1, maxScore: 1, issues: [], invalid: false };
    });
    const app = createApp({ token: "fixture", runs: f.runs, bench: f.bench } as AppDeps);
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve(
          app.request(`/api/v1/bench/jobs/${f.job.id}/cancel`, {
            method: "POST",
            headers: { authorization: "Bearer fixture" },
          }),
        ).then(async (r) => {
          expect(r.status).toBe(200);
          return BenchJob.parse(await r.json());
        }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 200);
        }),
      ]);
      expect(result?.state).toBe("cancelled");
      expect(f.store.getJob(f.job.id)?.state).toBe("cancelled");
      expect(score).toHaveBeenCalledTimes(1);
      expect(f.store.getTrial(f.trial.id)?.state).toBe("verifying");
      expect((await f.bench.cancel(f.job.id)).state).toBe("cancelled");
      expect(cancel).toHaveBeenCalledTimes(2);
    } finally {
      clearTimeout(timer);
      gate.resolve();
      await expect.poll(() => f.store.trials(f.job.id).every((t) => t.state === "done")).toBe(true);
    }
    expect(f.store.getTrial(f.trial.id)?.outcome?.evaluation).toBe(fail ? "invalid" : "valid");
    expect(f.store.getTrial("job.3")?.outcome?.issues).toContain("job cancelled");
    expect(f.store.getJob(f.job.id)?.state).toBe("cancelled");
  },
);

describe.each(["asi", "harbor", "external"])("%s effective solve timeout", (adapter) => {
  it.each([
    { label: "adapter default", cli: undefined, defaults: undefined, taskTimeout: undefined },
    { label: "resources default", cli: undefined, defaults: 9, taskTimeout: undefined },
    { label: "task over default", cli: undefined, defaults: 9, taskTimeout: 6 },
    { label: "CLI over task", cli: 3, defaults: 9, taskTimeout: 6 },
    { label: "CLI without resources", cli: 3, defaults: undefined, taskTimeout: undefined },
  ])("resolves $label before adapter planning", async ({ cli, defaults, taskTimeout }) => {
    const f = fixture(adapter === "external" ? "harbor" : adapter);
    write(join(f.source, "tasks/math/example/task_meta.yaml"), `id: ${task}\nstatus: final\n`);
    mkdirSync(join(f.source, "bench_runs/instances_seed31415", `${task}__seed31415/reference`), {
      recursive: true,
    });
    write(
      join(f.source, "tasks", task, "task.toml"),
      `[environment]
docker_image = "fixture"
[agent]
timeout_sec = 600
[verifier]
environment_mode = "separate"
timeout_sec = 120
`,
    );
    write(join(f.source, "tasks", task, "instruction.md"), "Fixture instruction\n");
    write(join(f.source, "tasks", task, "tests/test.sh"), "#!/bin/sh\nexit 0\n");
    let executable = adapter;
    if (adapter === "external") {
      executable = join(f.home, "adapter.cjs");
      write(
        executable,
        `#!${process.execPath}
let input = "";
process.stdin.on("data", c => input += c);
process.stdin.on("end", () => {
  const req = JSON.parse(input);
  console.log(JSON.stringify(req.op === "tasks" ? { tasks: [{ id: "${task}", title: null, supported: true, reason: null }] } : {
    spec: { backend: "process", command: ["echo", String(req.trial.timeoutMin ?? "adapter"), String(req.trial.resources?.cpus), String(req.trial.resources?.memGB)], timeoutMin: 17 }
  }));
});
`,
      );
      chmodSync(executable, 0o755);
    }
    const resources = join(f.home, "resources.json");
    write(
      resources,
      JSON.stringify({
        version: 1,
        default: { timeoutMin: defaults, cpus: 2, memGB: 3 },
        tasks: { [task]: { timeoutMin: taskTimeout, cpus: 3 } },
      }),
    );
    f.registry.put({
      name: "fixture",
      path: f.source,
      adapter: executable,
      resources,
      ...(adapter === "harbor"
        ? { config: { runtime: "official", harborPython: process.execPath } }
        : {}),
    });
    const job = await f.bench.submit({
      benchmark: "fixture",
      methods: [{ name: "empty", agent: "empty" }],
      timeoutMin: cli,
    });
    await expect.poll(() => f.store.trials(job.id)[0]?.state, { timeout: 5000 }).toBe("solving");
    const spec = f.submit.mock.calls[0]?.[0];
    if (spec && "requestId" in spec) throw new Error("Internal trial unexpectedly keyed");
    const effective = cli ?? taskTimeout ?? defaults;
    if (adapter === "harbor") {
      expect(spec?.backend).toBe("process");
      // Separate environments each get a build budget, plus setup, verification and cleanup.
      expect(spec?.timeoutMin).toBe((effective ?? 10) + 2 * 10 + 6 + 2 + 10);
      const request = JSON.parse(readFileSync(spec?.command?.[3] ?? "", "utf8"));
      expect(request.agent.overrideTimeoutSec).toBe(
        effective === undefined ? undefined : effective * 60,
      );
      return;
    }
    expect(spec?.timeoutMin).toBe(effective ?? (adapter === "external" ? 17 : undefined));
    if (adapter === "asi") {
      if (effective === undefined) expect(spec?.command).not.toContain("--timeout");
      else {
        const index = spec?.command?.indexOf("--timeout") ?? -1;
        expect(index).toBeGreaterThan(-1);
        expect(spec?.command?.[index + 1]).toBe(String(effective * 60));
      }
    } else if (adapter === "external") {
      expect(spec?.command).toEqual(["echo", String(effective ?? "adapter"), "3", "3"]);
      expect(spec?.resources).toMatchObject({ cpus: 3, memGB: 3 });
    }
  });
});

const agentIssue = "Agent stopped: model_unreachable (workspace routing discovery failed)";
function agentSession(f: ReturnType<typeof fixture>, recovered = false) {
  const turn = (error: unknown) =>
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", error } });
  write(
    join(f.runs.dirs(f.run.id).agent, "codex/sessions/2026/10/16/rollout-fixture.jsonl"),
    `${turn({ message: "workspace routing discovery failed" })}\n${recovered ? `${turn(null)}\n` : ""}`,
  );
}

it.each(["failed", "succeeded"] as const)(
  "skips verification for an Agent failure even when the solve %s",
  async (state) => {
    const f = fixture();
    f.store.putJob(f.job);
    f.store.putTrial({ ...f.trial, state: "solving", solveRunId: f.run.id });
    f.store.putRun({ ...f.run, state });
    agentSession(f);
    f.bench.start();
    await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
    expect(f.submit).not.toHaveBeenCalled();
    expect(f.store.getTrial(f.trial.id)?.outcome).toMatchObject({
      evaluation: "invalid",
      score: null,
      issues: [agentIssue, "verify skipped"],
    });
  },
);

it("verifies a recovered last turn and keeps the verifier's own timeout", async () => {
  const f = fixture();
  f.store.putJob({ ...f.job, resources: { [task]: { timeoutMin: 3 } } });
  f.store.putTrial({ ...f.trial, state: "solving", solveRunId: f.run.id });
  f.store.putRun(f.run);
  agentSession(f, true);
  vi.spyOn(AdapterClient.prototype, "verify").mockResolvedValue({
    spec: { backend: "process", command: ["true"], timeoutMin: 7 },
    issues: [],
  });
  f.bench.start();
  await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("verifying");
  const input = f.submit.mock.calls[0]?.[0];
  if (input && "requestId" in input) throw new Error("Internal trial unexpectedly keyed");
  expect(input?.timeoutMin).toBe(7);
});

it.each([
  [false, false],
  [true, false],
  [true, true],
] as const)(
  "classifies Codex startup failure (shared verifier: %s, model responded: %s)",
  async (inline, responded) => {
    const f = fixture();
    const solve = Run.parse({
      ...f.run,
      state: "failed",
      exitCode: 1,
      spec: {
        ...f.run.spec,
        ...(inline
          ? { backend: "docker", image: "fixture", after: { command: ["true"], timeoutMin: 1 } }
          : {}),
      },
      ...(inline
        ? { after: { state: "succeeded", exitCode: 0, reason: null, startedAt: at, endedAt: at } }
        : {}),
    });
    f.store.putJob(f.job);
    f.store.putRun(solve);
    f.store.putTrial({ ...f.trial, state: "solving", solveRunId: solve.id });
    const dirs = f.runs.dirs(solve.id);
    write(join(dirs.agent, "codex/config.toml"), "");
    write(
      dirs.log,
      "Error loading config.toml: Failed to read config file /orbit/agent/codex/config.toml: Permission denied (os error 13)\n\n[orbit] after phase output:\n",
    );
    if (responded)
      write(
        join(dirs.agent, "codex/sessions/rollout.jsonl"),
        `${JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "assistant", content: [{ text: "Played the game." }] },
        })}\n`,
      );
    vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
      score: 0,
      maxScore: 1,
      invalid: false,
      issues: [],
    });
    f.bench.start();
    await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
    const outcome = f.store.getTrial(f.trial.id)?.outcome;
    expect(outcome).toMatchObject({
      execution: "failed",
      evaluation: responded ? "valid" : "invalid",
      score: inline ? 0 : null,
      cleanup: "done",
    });
    expect(outcome?.failure).toBe(responded ? undefined : "infra");
    if (!responded)
      expect(outcome?.issues.join(" ")).toContain("Agent stopped: agent_configuration_failed");
    expect(f.submit).not.toHaveBeenCalled();
  },
);

it.each([false, true])("scores an Agent failure with an after phase: %s", async (inline) => {
  const f = fixture();
  f.runs.observeEvaluation = vi.fn();
  const solve = Run.parse({
    ...f.run,
    spec: {
      ...f.run.spec,
      ...(inline
        ? { backend: "docker", image: "fixture", after: { command: ["true"], timeoutMin: 1 } }
        : {}),
    },
    ...(inline
      ? { after: { state: "succeeded", exitCode: 0, reason: null, startedAt: at, endedAt: at } }
      : {}),
  });
  f.store.putJob(f.job);
  f.store.putRun(solve);
  f.store.putRun({ ...f.run, id: "verify" });
  f.store.putTrial({
    ...f.trial,
    state: inline ? "solving" : "verifying",
    solveRunId: solve.id,
    verifyRunId: inline ? null : "verify",
  });
  agentSession(f);
  vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
    score: 0.5,
    maxScore: 1,
    invalid: false,
    issues: [],
  });
  f.bench.start();
  await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
  expect(f.store.getTrial(f.trial.id)?.outcome).toMatchObject({
    evaluation: "invalid",
    failure: "model_unavailable",
    score: 0.5,
    issues: [agentIssue],
  });
  expect(f.runs.observeEvaluation).toHaveBeenCalledExactlyOnceWith(solve.id, false);
});

it.each([
  { thrown: new AdapterError("adapter score: exit 1"), failure: "scorer_error", own: false },
  { thrown: new TypeError("cannot read properties of undefined"), failure: "infra", own: true },
])("tells scorer failures from Orbit errors while scoring ($failure)", async (c) => {
  const f = fixture();
  f.store.putJob(f.job);
  f.store.putRun(f.run);
  f.store.putRun({ ...f.run, id: "verify" });
  f.store.putTrial({ ...f.trial, state: "verifying", solveRunId: f.run.id, verifyRunId: "verify" });
  vi.spyOn(AdapterClient.prototype, "score").mockRejectedValue(c.thrown);
  f.bench.start();
  await expect.poll(() => f.store.getTrial(f.trial.id)?.state).toBe("done");
  const outcome = f.store.getTrial(f.trial.id)?.outcome;
  expect(outcome).toMatchObject({ evaluation: "invalid", failure: c.failure, score: null });
  expect(outcome?.issues).toEqual([`score: ${c.own ? "Orbit error: " : ""}${c.thrown.message}`]);
  const logged = f.log.mock.calls
    .map(([line]) => String(line))
    .filter((l) => l.includes("scoring"));
  expect(logged).toHaveLength(c.own ? 1 : 0);
});

it.each([
  ["codex", "unavailable"],
  ["claude-code", "unavailable"],
  ["codex", "partial"],
  ["claude-code", "partial"],
  ["claude-code", "no-error"],
] as const)(
  "checks external agentTask transcripts for %s (%s), without inferring from missing actions",
  async (agent, response) => {
    const f = fixture();
    // Only the version probe runs here. The test supplies the transcript below.
    const cli = join(f.home, agent);
    write(cli, '#!/bin/sh\n[ "$1" = "--version" ] || exit 1\necho fixture-cli 1.0.0\n');
    chmodSync(cli, 0o755);
    vi.stubEnv(agent === "codex" ? "ORBIT_CODEX_DIR" : "ORBIT_CLAUDE_BIN", cli);
    const executable = join(f.home, "agent-adapter.cjs");
    write(
      executable,
      `#!${process.execPath}
let text = "";
process.stdin.on("data", chunk => text += chunk);
process.stdin.on("end", () => {
  const req = JSON.parse(text), say = value => console.log(JSON.stringify(value));
  if (req.op === "tasks") return say({ tasks: [{ id: "fixture", title: "Fixture", supported: true, reason: null }] });
  if (req.op === "solve") return say({ spec: { image: "fixture", agentTask: { instruction: "Complete the GUI task" } } });
  if (req.op === "verify") return say({ spec: { image: "fixture", command: ["true"] } });
  if (req.op === "score") return say({ score: 0 });
});
`,
    );
    chmodSync(executable, 0o755);
    f.registry.put({ name: "fixture", path: f.source, adapter: executable });
    const secret = "fixture-not-a-real-model-key";
    f.auth.put({ name: "fixture", harness: agent, kind: "api-key", secret });
    let runCount = 0;
    f.submit.mockImplementation(async (spec, options) => {
      const queued = Run.parse({
        ...f.run,
        id: `run-${++runCount}`,
        spec,
        state: "queued",
        startedAt: null,
      });
      f.store.putRun(queued);
      options?.onAccepted?.(queued);
      return queued;
    });
    const job = await f.bench.submit({
      benchmark: "fixture",
      methods: [{ name: "agent", agent, auth: "fixture" }],
    });
    await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("solving");
    const trial = f.store.trials(job.id)[0];
    if (!trial?.solveRunId) throw new Error("missing solve");
    const queued = f.runs.get(trial.solveRunId);
    if (!queued) throw new Error("missing solve run");
    expect(queued.spec.command).toContain("Complete the GUI task");
    expect(queued.spec.auth).toBe("fixture");
    const error = `Unauthorized: ${secret}`;
    const rows: unknown[] = [];
    if (agent === "codex") {
      if (response === "partial")
        rows.push({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "I choose to finish without actions." }],
          },
        });
      rows.push({
        type: "event_msg",
        payload: {
          type: "task_complete",
          error: { message: error, codex_error_info: "Unauthorized" },
        },
      });
    } else {
      if (response === "partial")
        rows.push({
          type: "assistant",
          message: { content: [{ type: "text", text: "I choose to finish without actions." }] },
        });
      if (response !== "no-error")
        rows.push({
          type: "assistant",
          isApiErrorMessage: true,
          error: "authentication_failed",
          message: { content: [{ type: "text", text: error }] },
        });
    }
    const dir = f.runs.dirs(queued.id);
    write(
      join(
        dir.agent,
        agent === "codex"
          ? "codex/sessions/2026/11/04/fixture.jsonl"
          : "claude/projects/-task/fixture.jsonl",
      ),
      `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    mkdirSync(dir.output, { recursive: true });
    const solve = {
      ...queued,
      state: "failed" as const,
      exitCode: 1,
      reason: "exit code 1",
      startedAt: at,
      endedAt: at,
      cleanup: "done" as const,
    };
    f.store.putRun(solve);
    f.runs.emit("change", { run: solve });
    if (response === "unavailable") {
      await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
      expect(f.submit).toHaveBeenCalledTimes(1);
      expect(f.store.getTrial(trial.id)?.outcome).toMatchObject({
        evaluation: "invalid",
        failure: "model_unavailable",
        score: null,
      });
      expect(f.store.getTrial(trial.id)?.outcome?.issues).toContain(
        "Agent stopped: model_authentication_failed (Unauthorized: [redacted])",
      );
      expect(JSON.stringify(f.bench.job(job.id))).not.toContain(secret);
      expect(f.bench.job(job.id).summary[0]?.valid).toBe(0);
    } else {
      await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("verifying");
      const verifyId = f.store.getTrial(trial.id)?.verifyRunId;
      const pending = verifyId ? f.runs.get(verifyId) : null;
      if (!pending) throw new Error("missing verification");
      mkdirSync(f.runs.dirs(pending.id).output, { recursive: true });
      const verify = {
        ...pending,
        state: "succeeded" as const,
        startedAt: at,
        endedAt: at,
        cleanup: "done" as const,
        exitCode: 0,
      };
      f.store.putRun(verify);
      f.runs.emit("change", { run: verify });
      await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
      expect(f.store.getTrial(trial.id)?.outcome).toMatchObject({ evaluation: "valid", score: 0 });
      expect(f.bench.job(job.id).summary[0]?.valid).toBe(1);
    }
  },
);

it("runs a calibration job, rescores it once and shows it in the catalog", async () => {
  const f = fixture();
  const executable = join(f.home, "calibration-adapter.cjs");
  write(
    executable,
    `#!${process.execPath}
let input = "";
process.stdin.on("data", c => input += c);
process.stdin.on("end", () => {
  const req = JSON.parse(input), say = value => console.log(JSON.stringify(value));
  if (req.op === "tasks") return say({
    tasks: ["a.1", "a.2", "b.1"].map(id => ({ id, title: null, supported: id !== "a.2", reason: id === "a.2" ? "needs a GPU" : null, tags: { oracle: "full" } })),
    capabilities: { category: "tool-workflow", methods: ["empty", "oracle", "codex"], conditions: {}, scoreKind: "binary", rescore: "evidence" }
  });
  if (req.op === "score") return say({ score: req.trial.method.agent === "oracle" ? 1 : 0 });
  say({ spec: { backend: "process", command: ["true"] } });
});
`,
  );
  chmodSync(executable, 0o755);
  f.registry.put({ name: "fixture", path: f.source, adapter: executable });
  let n = 0;
  f.submit.mockImplementation(async (spec, options) => {
    const queued = Run.parse({ ...f.run, id: `r${++n}`, spec, state: "queued", startedAt: null });
    f.store.putRun(queued);
    options?.onAccepted?.(queued);
    return queued;
  });
  // Every submitted run succeeds as soon as it is seen.
  const finishRuns = async () => {
    for (const r of f.store.listRuns({}))
      if (r.state === "queued") {
        const done = {
          ...r,
          state: "succeeded" as const,
          cleanup: "done" as const,
          exitCode: 0,
          startedAt: at,
          endedAt: at,
        };
        mkdirSync(f.runs.dirs(r.id).output, { recursive: true });
        f.store.putRun(done);
        f.runs.emit("change", { run: done });
      }
  };
  const job = await f.bench.calibrate({ benchmark: "fixture", sample: 5, seeds: 2 });
  expect(job.spec.tasks).toEqual(["a.1", "b.1"]);
  expect(job.spec.calibration).toEqual({ noOracle: [], rescore: true });
  expect(f.bench.job(job.id).calibration?.phase).toBe("running");
  await expect
    .poll(
      async () => {
        await finishRuns();
        return f.bench.job(job.id).calibration?.phase;
      },
      { timeout: 15_000 },
    )
    .toBe("done");
  const report = f.bench.job(job.id).calibration;
  expect(report?.calibrated).toBe(true);
  expect(report?.checks.find((c) => c.name === "rescore reproduces scores")).toMatchObject({
    result: "passed",
  });
  expect(f.store.trials(job.id).map((t) => t.history.length)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
  // The catalog lists in the background; once listed it shows coverage and the calibration.
  expect(f.bench.catalog().entries[0]).toMatchObject({
    calibrations: [{ job: job.id, calibrated: true }],
    jobs: 1,
  });
  await expect.poll(() => f.bench.catalog().entries[0]?.listing?.coverage.supported).toBe(2);
  const entry = f.bench.catalog().entries[0];
  expect(entry).toMatchObject({ listingError: null, methods: [] });
  expect(entry?.listing).toMatchObject({ oracleTasks: 2, coverage: { total: 3 } });
  expect(entry?.calibrations[0]?.job).toBe(job.id);
});

it("keeps configuration and Agent evidence beyond newer control jobs", async () => {
  const f = fixture();
  vi.spyOn(AgentRegistry.prototype, "info").mockImplementation(async (definition) => ({
    definition,
    available: true,
    detail: "explicit test fixture",
    version: "fixture-cli",
  }));
  const saved = BenchJob.parse({
    ...f.job,
    id: "older-configurations",
    state: "done",
    endedAt: at,
    capabilities: {
      methods: ["cli", "external"],
      requires: ["mcp"],
      conditions: {},
      scoreKind: "binary",
      rescore: "none",
    },
    spec: {
      ...f.job.spec,
      taskPrompts: {
        [task]: { originalDigest: `sha256:${"1".repeat(64)}`, selected: "a".repeat(32_768) },
      },
      methods: [
        { name: "solver", agent: "codex", auth: "fixture" },
        { name: "scripted", agent: "external", entrypoint: "fixture:run" },
      ],
    },
  });
  f.store.putJob(saved);
  for (const method of saved.spec.methods)
    f.store.putTrial(
      Trial.parse({
        ...f.trial,
        id: `${saved.id}.${method.name}`,
        jobId: saved.id,
        method: method.name,
        state: "done",
        endedAt: at,
        outcome: {
          execution: "succeeded",
          evaluation: "valid",
          score: 1,
          maxScore: 1,
          cleanup: "done",
          issues: [],
        },
      }),
    );
  addNewerUnrelatedJobs(f, 10_001);
  const full = vi.spyOn(f.store, "methodJobs");
  const catalog = await f.bench.agentCatalog();
  expect(full).not.toHaveBeenCalled();
  expect(catalog.agents.find((agent) => agent.definition.name === "codex")).toMatchObject({
    usage: { jobs: 1, trials: 1, valid: 1, benchmarks: ["fixture"] },
    capabilities: { mcp: { evidence: true } },
    evidence: { kind: "trial", ref: `${saved.id}.solver`, job: saved.id },
  });
  expect(catalog.external).toEqual([
    { entrypoint: "fixture:run", benchmarks: ["fixture"], jobs: 1, lastAt: at },
  ]);
  const methods = f.bench.methods().methods;
  expect(methods.map((method) => method.name).sort()).toEqual(["scripted", "solver"]);
  expect(methods.every((method) => method.revisions[0]?.results[0]?.job === saved.id)).toBe(true);
  expect(full.mock.results[0]?.value).toMatchObject([
    { spec: { taskPrompts: saved.spec.taskPrompts } },
  ]);
  expect(f.submit).not.toHaveBeenCalled();
});

function addNewerUnrelatedJobs(f: ReturnType<typeof fixture>, count: number) {
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  f.store.tx(() => {
    for (let i = 0; i < count; i++)
      f.store.putJob({
        ...f.job,
        id: `newer-unrelated-${i}`,
        spec: { ...f.job.spec, benchmark: "unrelated" },
        state: "done",
        createdAt,
        endedAt: createdAt,
      });
  });
}

it.each([0, 10_001])("checks recorded lineage with %i newer unrelated jobs", async (newer) => {
  const f = fixture();
  const executable = join(f.home, "rev-adapter.cjs");
  write(
    executable,
    `#!${process.execPath}
let input = "";
process.stdin.on("data", c => input += c);
process.stdin.on("end", () => {
  const req = JSON.parse(input), say = value => console.log(JSON.stringify(value));
  if (req.op === "tasks") return say({ tasks: [{ id: "t", title: null, supported: true, reason: null }],
    capabilities: { methods: ["external", "empty"], conditions: {}, scoreKind: "binary", rescore: "evidence" } });
  say({ spec: { backend: "process", command: ["true"] } });
});
`,
  );
  chmodSync(executable, 0o755);
  f.registry.put({ name: "fixture", path: f.source, adapter: executable });
  const ext = {
    name: "pol",
    agent: "external" as const,
    entrypoint: "pol:make",
    config: { k: "1" },
  };
  const a = await f.bench.submit({
    benchmark: "fixture",
    methods: [ext, { name: "empty", agent: "empty" }],
  });
  const rev = a.revisions.pol?.revision;
  expect(rev).toMatch(/^[0-9a-f]{12}$/);
  expect(a.revisions.empty).toBeUndefined();
  // Same content, other name: same revision; other config: another one.
  const b = await f.bench.submit({ benchmark: "fixture", methods: [{ ...ext, name: "pol2" }] });
  expect(b.revisions.pol2?.revision).toBe(rev);
  const evidence = f.store.trials(a.id)[0];
  if (!evidence) throw new Error("missing fixture trial");
  await expect(
    f.bench.submit({
      benchmark: "fixture",
      methods: [ext],
      lineage: { pol: { parent: rev, note: "Only metadata changed", informedBy: [evidence.id] } },
    }),
  ).rejects.toThrow("parent revision matches this method");
  const rerun = await f.bench.submit({
    benchmark: "fixture",
    methods: [ext],
    lineage: { pol: { note: "Retry the same method", informedBy: [evidence.id] } },
  });
  expect(rerun.revisions.pol?.revision).toBe(rev);
  expect(rerun.spec.lineage.pol?.parent).toBeUndefined();
  await expect(
    f.bench.submit({
      benchmark: "fixture",
      methods: [{ ...ext, config: { k: "2" } }],
      lineage: { pol: { parent: "0123456789ab" } },
    }),
  ).rejects.toThrow("parent revision 0123456789ab is not in any job");
  await expect(
    f.bench.submit({ benchmark: "fixture", methods: [ext], lineage: { other: {} } }),
  ).rejects.toThrow("lineage names no method of this job: other");
  addNewerUnrelatedJobs(f, newer);
  const c = await f.bench.submit({
    benchmark: "fixture",
    methods: [{ ...ext, config: { k: "2" } }],
    lineage: { pol: { parent: rev, note: "new k" } },
  });
  expect(c.revisions.pol?.revision).not.toBe(rev);
  expect(c.spec.lineage.pol).toMatchObject({ parent: rev, note: "new k", informedBy: [] });
  f.bench.library.label("fixture", { identity: { id: "fx", name: "Fixture" } });
  const entry = f.bench.catalog().entries[0];
  expect(entry).toMatchObject({ identity: { id: "fx" }, identitySource: "label" });
});

it("persists taxonomy through the labels API and clears it without changing execution settings", async () => {
  const f = fixture();
  const app = createApp({ token: "fixture", runs: f.runs, bench: f.bench } as AppDeps);
  const labels = {
    identity: { id: "fx", name: "Fixture" },
    taxonomy: {
      domains: ["science"],
      taskTypes: ["analysis"],
      targets: null,
      participants: [],
    },
  };
  const request = (body: object) =>
    app.request("/api/v1/benchmarks/fixture/labels", {
      method: "PATCH",
      headers: { authorization: "Bearer fixture", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const before = f.registry.get("fixture");
  expect((await request(labels)).status).toBe(200);
  const persisted = new BenchmarkRegistry(f.paths.benchmarks).get("fixture");
  expect(persisted?.labels).toEqual(labels);
  expect(persisted?.config).toEqual(before?.config);
  expect(persisted?.adapter).toEqual(before?.adapter);
  expect((await request({ taxonomy: { interfaces: ["harbor"] } })).status).toBe(400);
  expect(f.registry.get("fixture")?.labels).toEqual(labels);
  expect((await request({ identity: labels.identity })).status).toBe(200);
  expect(f.registry.get("fixture")?.labels).toEqual({ identity: labels.identity });
});

it.each([0, 10_001])(
  "accepts legacy lineage and effective profile models with %i newer jobs",
  async (newer) => {
    const f = fixture();
    vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
      AdapterTasksResponse.parse({
        tasks: [{ id: "t", title: null, supported: true, reason: null }],
      }),
    );
    vi.spyOn(AgentRegistry.prototype, "info").mockImplementation(async (definition) => ({
      definition,
      available: true,
      detail: "explicit test fixture",
      version: "fixture-cli 1",
    }));
    vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({
      spec: { backend: "process", command: ["true"] },
      issues: [],
    });
    f.auth.put({
      name: "p1",
      harness: "codex",
      kind: "api-key",
      model: "model-one",
      secret: "test-key-one",
    });
    f.auth.put({
      name: "p2",
      harness: "codex",
      kind: "api-key",
      model: "model-two",
      secret: "test-key-two",
    });
    const submit = (auth: string, model?: string) =>
      f.bench.submit({
        benchmark: "fixture",
        methods: [{ name: "sol", agent: "codex", auth, model }],
      });
    const one = await submit("p1");
    const two = await submit("p2");
    expect(one.revisions.sol?.basis.model).toBe("model-one");
    expect(two.revisions.sol?.basis.model).toBe("model-two");
    expect(one.revisions.sol?.revision).not.toBe(two.revisions.sol?.revision);
    const explicit = await submit("p2", "model-one");
    expect(explicit.revisions.sol?.revision).toBe(one.revisions.sol?.revision);
    expect(JSON.stringify(one.revisions)).not.toContain("test-key");
    const legacy = {
      ...one,
      id: "legacy",
      revisions: {},
      spec: {
        ...one.spec,
        methods: [{ name: "sol", agent: "codex", auth: "p1", model: "legacy-model" }],
      },
    };
    f.store.putJob(legacy);
    const parent = jobRevision(legacy, "sol");
    expect(parent?.approximate).toBe(true);
    addNewerUnrelatedJobs(f, newer);
    const child = await f.bench.submit({
      benchmark: "fixture",
      methods: [{ name: "sol", agent: "codex", auth: "p1", model: "new-model" }],
      lineage: { sol: { parent: parent?.revision } },
    });
    expect(child.spec.lineage.sol?.parent).toBe(parent?.revision);
  },
);

it("serves repeatable usage and rejects mixed benchmark evidence through HTTP", async () => {
  const f = fixture();
  const snapshot = f.registry.get("fixture");
  if (!snapshot) throw new Error("missing fixture registration");
  const details = [64, 4].map((memGB, index) => {
    const id = `usage-${index}`;
    const createdAt = `2026-11-0${index + 1}T00:00:00.000Z`;
    const job = BenchJob.parse({
      ...f.job,
      id,
      createdAt,
      state: "done",
      spec: {
        ...f.job.spec,
        methods: [{ name: "agent", agent: "external", entrypoint: "usage-fixture" }],
      },
      benchmarkSnapshot: snapshot,
    });
    const run = Run.parse({
      ...f.run,
      id: `${id}-solve`,
      createdAt,
      spec: { ...f.run.spec, resources: { ...f.run.spec.resources, memGB } },
      usage: { samples: 3, peakMemGB: 3, peakCpus: 1, meanCpus: 1, peakGpuMemGB: null },
    });
    f.store.putJob(job);
    f.store.putRun(run);
    f.store.putTrial({
      ...f.trial,
      id: `${id}.1`,
      jobId: id,
      method: "agent",
      state: "done",
      solveRunId: run.id,
    });
    return job;
  });
  const app = createApp({ token: "fixture", runs: f.runs, bench: f.bench } as AppDeps);
  const headers = { authorization: "Bearer fixture" };
  const response = await app.request("/api/v1/bench/usage?jobs=usage-1,usage-0", { headers });
  expect(response.status).toBe(200);
  const body = BenchUsage.parse(await response.json());
  expect(body.rows[0]?.requested.memGB).toBe(4);
  expect(body.rows[0]?.notes.join(" ")).toContain("usage-1-solve");
  const wrong = details[1];
  if (!wrong) throw new Error("missing fixture job");
  f.store.putJob({ ...wrong, spec: { ...wrong.spec, benchmark: "other" } });
  const denied = await app.request("/api/v1/bench/usage?jobs=usage-1,usage-0", { headers });
  expect(denied.status).toBe(400);
  expect(await denied.json()).toMatchObject({
    error: expect.stringMatching(/cannot combine usage.*separately/),
  });
  expect(f.submit).not.toHaveBeenCalled();
});

it("returns saved comparison metadata while accepting older replies without it", () => {
  const f = fixture();
  f.store.putJob(f.job);
  const comparison = f.bench.compare([f.job.id]);
  expect(comparison.jobs).toEqual([f.job]);
  expect(BenchCompare.parse(comparison).jobs).toEqual([f.job]);
  const { jobs: _jobs, ...legacy } = comparison;
  expect(BenchCompare.parse(legacy).jobs).toBeUndefined();
});

it("skips an unchanged comparison and invalidates it for each source of evidence", async () => {
  const f = fixture();
  const job = { ...f.job, state: "done" as const, endedAt: at };
  const trial = Trial.parse({
    ...f.trial,
    state: "done",
    endedAt: at,
    solveRunId: f.run.id,
    outcome: {
      score: 0,
      maxScore: 1,
      execution: "succeeded",
      evaluation: "valid",
      cleanup: "done",
      issues: [],
    },
  });
  f.store.putJob(job);
  f.store.putJob({ ...job, id: "other" });
  f.store.putRun(f.run);
  f.store.putTrial(trial);
  const create = () =>
    createApp({ token: "fixture", runs: f.runs, bench: f.bench, store: f.store } as AppDeps);
  const app = create();
  const compare = vi.spyOn(f.bench, "compare");
  const read = (tag = "", jobs = "job,other", server = app) =>
    server.request(`/api/v1/bench/compare?jobs=${jobs}`, {
      headers: { authorization: "Bearer fixture", "If-None-Match": tag },
    });
  const fresh = async (tag = "", jobs?: string, server?: typeof app) => {
    const res = await read(tag, jobs, server);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const next = res.headers.get("etag") ?? "";
    expect(next).toMatch(/^W\/"[^"]+"$/);
    expect(next).not.toBe(tag);
    return { tag: next, value: BenchCompare.parse(await res.json()) };
  };
  const first = await fresh();
  expect(first.value.columns[0]?.tokenUsage?.recordedRuns).toBe(0);
  for (const tag of [first.tag, `"other", ${first.tag.slice(2)}`]) {
    const res = await read(tag);
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe(first.tag);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.text()).toBe("");
  }
  expect(compare).toHaveBeenCalledTimes(1);
  expect((await read("*")).status).toBe(304);
  expect((await read("*", "missing")).status).toBe(404);
  const denied = await app.request("/api/v1/bench/compare?jobs=job,other", {
    headers: { "If-None-Match": first.tag },
  });
  expect(denied.status).toBe(401);
  const reversed = await fresh(first.tag, "other,job");
  expect(reversed.value.jobs?.map((j) => j.id)).toEqual(["other", "job"]);
  await fresh(first.tag, undefined, create());
  expect((await read(first.tag, "job,job")).status).toBe(400);
  expect((await read(first.tag, "")).status).toBe(400);
  f.store.putRun({
    ...f.run,
    tokens: {
      input: 7,
      output: 3,
      calls: 2,
      cachedInput: 1,
      cacheWrite: null,
      reasoning: null,
      source: "session",
    },
  });
  const usage = await fresh(first.tag);
  expect(usage.value.columns[0]?.tokenUsage?.recordedRuns).toBe(1);
  f.store.putTrial(Trial.parse({ ...trial, outcome: { ...trial.outcome, score: 1 } }));
  const rescored = await fresh(usage.tag);
  expect(rescored.value.rows).not.toEqual(first.value.rows);
  f.store.putJob({ ...job, folder: "review" });
  const moved = await fresh(rescored.tag);
  expect(moved.value.jobs?.[0]?.folder).toBe("review");
  const second = new DatabaseSync(f.paths.db);
  try {
    second
      .prepare("UPDATE bench_jobs SET doc = json_set(doc, '$.folder', ?) WHERE id = ?")
      .run("changed", job.id);
  } finally {
    second.close();
  }
  const external = await fresh(moved.tag);
  expect(external.value.jobs?.[0]?.folder).toBe("changed");
  f.store.deleteJob("other");
  const missing = await read(external.tag);
  expect(missing.status).toBe(404);
  expect(missing.headers.has("etag")).toBe(false);
});
