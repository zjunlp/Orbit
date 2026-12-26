// Real contracts, store and lifecycle with explicit synthetic model/adapter/Run replies; no inference.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { CalibrationLifecycle } from "../src/bench/calibration.ts";
import { planConsolidation } from "../src/bench/consolidate.ts";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { registerBench } from "../src/cli/bench.ts";
import { calibrate } from "../src/cli/calibrate.ts";
import type { OrbitClient } from "../src/client/index.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchJob,
  BenchJobSpec,
  CalibrationReport,
  CalibrationRequest,
  formatCalibration,
  NodeResources,
  Run,
} from "../src/contracts/index.ts";
import { contentDigest } from "../src/lib/content-digest.ts";
import { RunService } from "../src/runs/service.ts";
import * as sessions from "../src/sessions/index.ts";
import { Store } from "../src/store/index.ts";

const fixtures: { home: string; store: Store; runs: RunService; bench: BenchService }[] = [];
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    f.bench.stop();
    await f.runs.stop();
    f.store.close();
    rmSync(f.home, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function plan(count = 2) {
  const items = Array.from({ length: count }, (_, i) => {
    const content = {
      taskId: "task",
      benchmarkProfile: "synthetic",
      initialStateId: String(i),
      initialStateDigest: `sha256:${"a".repeat(64)}`,
      environmentSeed: 7,
      policySeed: 0 as const,
      repetition: 0,
    };
    return { ...content, sampleId: contentDigest(content) };
  });
  return { version: 1 as const, items, digest: contentDigest(items) };
}

function fixture(fixedBatch = true) {
  const home = mkdtempSync(join(tmpdir(), "orbit-policy-calibrate-"));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const store = new Store(paths.db);
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: "synthetic", path: home, adapter: "manifest" });
  // Cancellation may wake the scheduler. Keep unrelated synthetic Runs queued.
  const probe = async () =>
    NodeResources.parse({
      node: paths.node,
      probedAt: new Date().toISOString(),
      gpus: [],
      gpuError: null,
      cpu: { count: 2, load1: 0, busy: 0 },
      memory: { totalGB: 8, availableGB: 4 },
      disk: { path: paths.data, totalGB: 32, freeGB: 0 },
    });
  const runs = new RunService({ store, paths, probe });
  const deps = { store, paths, runs, registry, self: [process.execPath] };
  const bench = new BenchService(deps);
  fixtures.push({ home, store, runs, bench });
  const profile = {
    id: "synthetic",
    observations: {},
    action: {
      semantic: "control",
      shape: [1],
      controller: "native",
      frame: "world",
      unit: "normalized",
      rotation: "none",
      gripper: "native",
    },
  };
  bench.policies.put({
    name: "synthetic",
    version: "fixture",
    kind: "model",
    connector: "openpi-ws",
    profile,
    checkpointDigest: `sha256:${"a".repeat(64)}`,
    normalizationDigest: `sha256:${"b".repeat(64)}`,
    service: {
      name: "policy",
      image: `sha256:${"c".repeat(64)}`,
      command: ["true"],
      gpus: 0,
      healthcheck: { command: ["true"] },
    },
  });
  vi.spyOn(AdapterClient.prototype, "tasks").mockResolvedValue(
    AdapterTasksResponse.parse({
      tasks: [{ id: "task", title: null, supported: true, reason: null, tags: {} }],
      capabilities: {
        kind: "other",
        category: "embodied-policy",
        methods: ["policy"],
        conditions: {},
        scoreKind: "binary",
        rescore: "evidence",
        profiles: ["sim", "sync", "step"],
        domains: ["embodied"],
        calibration: { oracle: "none", seedsVary: true },
        embodied: {
          profile: "synthetic",
          semanticProfile: profile,
          observationMap: {},
          ...(fixedBatch ? { batch: { maxEpisodes: 128 } } : {}),
        },
      },
    }),
  );
  const solve = vi
    .spyOn(AdapterClient.prototype, "solve")
    .mockResolvedValue({ spec: { image: "synthetic", command: ["true"] }, issues: [] });
  vi.spyOn(AdapterClient.prototype, "verify").mockResolvedValue({
    spec: { image: "synthetic", command: ["true"], resources: { gpus: 0 } },
    issues: [],
  });
  const score = vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
    score: 0,
    maxScore: 1,
    invalid: false,
    issues: [],
  });
  let sequence = 0;
  const submit = vi.spyOn(runs, "submit").mockImplementation(async (spec, options) => {
    const run = Run.parse({
      id: `run-${++sequence}`,
      spec,
      state: "queued",
      reason: null,
      exitCode: null,
      node: "synthetic",
      image: null,
      containerId: null,
      lease: null,
      code: null,
      cleanup: "pending",
      note: "",
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
    });
    store.putRun(run);
    options?.onAccepted?.(run);
    mkdirSync(runs.dirs(run.id).output, { recursive: true });
    return run;
  });
  const finish = (id: string | null, state: "succeeded" | "cancelled" = "succeeded") => {
    const run = id ? store.getRun(id) : null;
    if (!run) throw new Error("missing synthetic Run");
    const done = {
      ...run,
      state,
      cleanup: "done" as const,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };
    store.putRun(done);
    runs.emit("change", { run: done });
    return done;
  };
  const cancel = vi.spyOn(runs, "cancel").mockImplementation(async (id) => finish(id, "cancelled"));
  const request = {
    benchmark: "synthetic",
    policyRef: "synthetic",
    samplePlan: plan(),
    budgetMin: 20,
  };
  async function firstScores(id: string) {
    await expect.poll(() => store.trials(id).every((t) => t.state === "solving")).toBe(true);
    finish(store.trials(id)[0]?.solveRunId ?? null);
    await expect.poll(() => store.trials(id).every((t) => t.state === "verifying")).toBe(true);
    for (const t of store.trials(id)) finish(t.verifyRunId);
    await expect.poll(() => store.trials(id)[0]?.history.length).toBe(1);
    await expect.poll(() => store.trials(id)[0]?.state).toBe("verifying");
  }
  return {
    home,
    paths,
    store,
    runs,
    registry,
    deps,
    bench,
    solve,
    score,
    submit,
    cancel,
    finish,
    request,
    firstScores,
  };
}

function addNewerHistory(store: Store, count = 10_001): void {
  const createdAt = new Date(Date.now() + 60_000).toISOString();
  const job = BenchJob.parse({
    id: "history",
    spec: { benchmark: "unrelated", methods: [{ name: "empty", agent: "empty" }] },
    state: "done",
    createdAt,
    endedAt: createdAt,
  });
  store.tx(() => {
    for (let i = 0; i < count; i++) store.putJob({ ...job, id: `history-${i}` });
  });
}

it("bounds policy requests and rejects mixing legacy calibration fields or oversized direct jobs", () => {
  const input = { benchmark: "synthetic", policyRef: "synthetic", samplePlan: plan() };
  expect(CalibrationRequest.parse(input)).toMatchObject({ budgetMin: 20, rescore: true });
  for (const extra of [
    { samplePlan: plan(1) },
    { samplePlan: plan(6) },
    { budgetMin: 31 },
    { seeds: 2 },
    { oracle: true },
  ])
    expect(CalibrationRequest.safeParse({ ...input, ...extra }).success).toBe(false);
  expect(CalibrationRequest.safeParse({ benchmark: "b", sample: 3, seeds: 2 }).success).toBe(true);
  expect(
    BenchJobSpec.safeParse({
      benchmark: "b",
      samplePlan: plan(6),
      batchSize: 6,
      calibration: { mode: "policy", budgetMin: 20 },
      methods: [{ name: "p", agent: "policy", policyRef: "p" }],
    }).success,
  ).toBe(false);
});

it("explains how to validate a policy when the benchmark has no fixed batches", async () => {
  const f = fixture(false);
  await expect(f.bench.calibrate(f.request)).rejects.toThrow(
    /orbit bench run synthetic --method model=policy,policyRef=synthetic --sample-plan samples\.json.*orbit bench rescore JOB --trial TRIAL/,
  );
  expect(f.submit).not.toHaveBeenCalled();
  expect(f.store.listJobs()).toHaveLength(0);
});

it.each(["model", "calibration"] as const)(
  "checks the reviewed policy digest for a %s registration before publishing a job",
  async (kind) => {
    const f = fixture();
    const policy = f.bench.policies.get("synthetic");
    if (!policy) throw new Error("missing fixture policy");
    const original = f.bench.policies.put({ ...policy, kind });
    const method = { name: "reviewed", agent: "policy", policyRef: original.name };
    const submission = {
      benchmark: f.request.benchmark,
      samplePlan: f.request.samplePlan,
      methods: [method],
    };
    const updated = f.bench.policies.put({
      ...original,
      checkpointDigest: `sha256:${"d".repeat(64)}`,
    });
    await expect(
      f.bench.submit({
        ...submission,
        expectedPolicyDigests: { [method.name]: contentDigest(original) },
      }),
    ).rejects.toThrow(/registered policy synthetic changed since review/);
    await expect(
      f.bench.submit({
        ...submission,
        expectedPolicyDigests: { [updated.name]: contentDigest(updated) },
      }),
    ).rejects.toThrow(/expected policy digest has no matching policy method/);
    expect(f.store.listJobs()).toEqual([]);
    expect(f.submit).not.toHaveBeenCalled();

    f.bench.policies.put({ ...updated, recommendedScope: { profiles: ["other-profile"] } });
    const job = await f.bench.submit({
      ...submission,
      expectedPolicyDigests: { [method.name]: contentDigest(updated) },
    });
    expect(f.store.getJob(job.id)?.spec.methods[0]?.policySnapshot).toEqual(updated);
    expect(f.store.getJob(job.id)?.spec).not.toHaveProperty("expectedPolicyDigests");
    await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
  },
);

it("keeps checkpoint scope warnings advisory and exposes them in both CLI output modes", async () => {
  const f = fixture();
  const original = f.bench.policies.get("synthetic");
  if (!original) throw new Error("Missing fixture policy");
  const listing = await AdapterClient.prototype.tasks();
  for (const task of listing.tasks) task.tags.taskType = "FetchType";
  f.bench.policies.put({
    ...original,
    recommendedScope: { profiles: ["chores-small/1"], taskTypes: ["PickupType"] },
  });
  const job = await f.bench.calibrate(f.request);
  expect(job.policyWarnings).toEqual([
    "policy: synthetic recommends chores-small/1. This plan uses synthetic.",
    "policy: synthetic recommends PickupType. The plan also includes FetchType.",
  ]);
  expect(f.store.getJob(job.id)?.policyWarnings).toEqual(job.policyWarnings);
  expect(job.spec.methods[0]?.policySnapshot).toEqual(original);
  await f.firstScores(job.id);
  f.finish(f.store.trials(job.id)[0]?.verifyRunId ?? null);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  const report = CalibrationReport.parse(f.bench.job(job.id).calibration);
  expect(report).toMatchObject({ calibrated: true, policyWarnings: job.policyWarnings });

  const client = {
    benchCalibrate: async () => job,
    benchJob: async () => ({ calibration: report }),
  } as unknown as OrbitClient;
  const planPath = join(f.home, "samples.json");
  writeFileSync(planPath, JSON.stringify(f.request.samplePlan));
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  const args = [
    "bench",
    "calibrate",
    job.spec.benchmark,
    "--policy",
    f.request.policyRef,
    "--sample-plan",
    planPath,
  ];
  for (const json of [false, true]) {
    stderr.mockClear();
    const program = new Command();
    const print = vi.fn();
    registerBench(program, async () => client, print);
    await program.parseAsync(json ? [...args, "--json"] : args, { from: "user" });
    expect(print).toHaveBeenCalledWith(json ? true : undefined, report, expect.any(Function));
    if (json) expect(stderr).not.toHaveBeenCalled();
    else
      for (const warning of job.policyWarnings ?? [])
        expect(stderr).toHaveBeenCalledWith(`Warning: ${warning}`);
  }
});

it("accepts valid zero native scores, shares a solve, rescores one episode and keeps policy checks apart", async () => {
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await f.firstScores(job.id);
  const other = structuredClone(f.store.trials(job.id)[1]);
  f.finish(f.store.trials(job.id)[0]?.verifyRunId ?? null);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  const detail = f.bench.job(job.id);
  const report = detail.calibration;
  expect(report).toMatchObject({
    mode: "policy",
    policyRef: "synthetic",
    samples: 2,
    calibrated: true,
    budget: { minutes: 20 },
  });
  expect(report?.checks.every((c) => c.result === "passed")).toBe(true);
  expect(f.solve).toHaveBeenCalledTimes(1);
  expect(f.submit).toHaveBeenCalledTimes(4);
  expect(detail.trials[1]).toEqual(other);
  expect(detail.trials[0]?.outcome?.score).toBe(0);
  const entry = f.bench.catalog().entries[0];
  expect(entry).toMatchObject({
    calibrations: [],
    policyChecks: [{ job: job.id, calibrated: true }],
  });
  expect(formatCalibration(report as NonNullable<typeof report>)).toContain(
    "policy integration passed",
  );
  const client = {
    benchCalibrate: vi.fn().mockResolvedValue(job),
    benchJob: vi.fn().mockResolvedValue(detail),
  };
  const { benchmark, ...options } = f.request;
  expect(
    await calibrate(async () => client as unknown as OrbitClient, benchmark, {
      ...options,
      waitMin: 1,
    }),
  ).toEqual(report);
  expect(client.benchCalibrate).toHaveBeenCalledWith(
    expect.objectContaining({ policyRef: "synthetic", budgetMin: 20, samplePlan: plan() }),
  );
  expect(() =>
    planConsolidation({
      target: detail,
      donors: [],
      oldRuns: new Map(),
      failures: new Map(),
      flags: { sources: [] },
    }),
  ).toThrow(/bounded execution/);
});

it("does not accept a calibration fixture as evidence of a real model integration", async () => {
  const f = fixture();
  const policy = f.bench.policies.get("synthetic");
  if (!policy) throw new Error("missing fixture");
  f.bench.policies.put({ ...policy, kind: "calibration" });
  await expect(f.bench.calibrate(f.request)).rejects.toThrow(/real model/);
  expect(f.submit).not.toHaveBeenCalled();
});

it("applies connector validation to an existing policy before queuing work", async () => {
  const f = fixture();
  const policy = f.bench.policies.get("synthetic");
  if (!policy) throw new Error("missing fixture");
  const legacy = { ...policy, connector: "openpi-ws", ioAdapter: "gr00t-flat" };
  writeFileSync(join(f.home, "policies.json"), JSON.stringify({ policies: [legacy] }));
  await expect(f.bench.calibrate(f.request)).rejects.toThrow(/OpenPI requires its native/);
  expect(f.submit).not.toHaveBeenCalled();
});

it.each(["queued", "starting"] as const)(
  "enforces the total budget while %s and never reports a cancelled check as calibrated",
  async (state) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const f = fixture();
    const job = await f.bench.calibrate(f.request);
    await setImmediate();
    expect(f.submit).toHaveBeenCalledTimes(1);
    const queued = f.store.getRun(f.store.trials(job.id)[0]?.solveRunId ?? "");
    if (!queued) throw new Error("missing synthetic queued Run");
    f.store.putRun({ ...queued, state });
    await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
    await setImmediate();
    const detail = f.bench.job(job.id);
    expect(detail.job).toMatchObject({
      state: "cancelled",
      calibrationExpiredAt: expect.any(String),
      rescore: { state: "done" },
    });
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(detail.calibration).toMatchObject({ phase: "done", calibrated: false });
    expect(detail.calibration?.checks.find((c) => c.name === "acceptance budget")?.result).toBe(
      "failed",
    );
  },
);

it("retries an expired policy budget after storage recovers without a new Run event", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  f.store.db.exec("PRAGMA query_only=ON");
  await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeUndefined();
  f.store.db.exec("PRAGMA query_only=OFF");
  await vi.advanceTimersByTimeAsync(32_000);
  await setImmediate();
  expect(f.store.getJob(job.id)).toMatchObject({
    state: "cancelled",
    calibrationExpiredAt: expect.any(String),
  });
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("coalesces calibration Run events and retries a failed deferred lookup until stopped", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  const source = f.store.getRun(f.store.trials(job.id)[0]?.solveRunId ?? "");
  if (!source) throw new Error("missing synthetic Run");
  const run = { ...source, id: "unlinked" };
  const read = vi.spyOn(f.store, "hasOpenTrials").mockImplementationOnce(() => {
    throw new Error("fixture lookup failure");
  });
  for (let i = 0; i < 10; i++) f.runs.emit("change", { run });
  await setImmediate();
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1_001);
  expect(read).toHaveBeenCalledTimes(2);
  f.runs.emit("change", { run });
  f.bench.stop();
  await setImmediate();
  expect(read).toHaveBeenCalledTimes(2);
});

it("keeps the budget armed if the transaction settling a policy check rolls back", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = fixture();
  const job = await f.bench.calibrate({ ...f.request, rescore: false });
  await setImmediate();
  f.bench.stop();
  const { runs, store } = f;
  const cancel = vi.fn(async () => {});
  const lifecycle = new CalibrationLifecycle({
    store,
    runs,
    cancel,
    rescore: vi.fn(),
    stopped: () => false,
  });
  lifecycle.arm(job);
  const trials = store.trials(job.id);
  const run = store.getRun(trials[0]?.solveRunId ?? "");
  if (!run) throw new Error("missing synthetic Run");
  const endedAt = new Date().toISOString();
  expect(() =>
    store.tx(() => {
      for (const trial of trials) store.putTrial({ ...trial, state: "done", endedAt });
      store.putRun({ ...run, state: "succeeded", endedAt });
      const result = lifecycle.settle({ ...job, state: "done", endedAt });
      expect(result.calibrationExecutionEndedAt).toBeTruthy();
      throw new Error("fixture rollback");
    }),
  ).toThrow("fixture rollback");
  expect(store.getJob(job.id)?.calibrationExecutionEndedAt).toBeUndefined();
  await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
  expect(cancel).toHaveBeenCalledOnce();
  lifecycle.stop();
});

it("stops all initial CPU verifiers and skips automatic rescore after budget exhaustion", async () => {
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null);
  await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "verifying")).toBe(true);
  const current = f.store.getJob(job.id);
  if (!current) throw new Error("missing job");
  f.store.putJob({ ...current, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  await f.bench.enforceCalibrationBudgets();
  await setImmediate();
  expect(f.cancel).toHaveBeenCalledTimes(2);
  expect(f.submit).toHaveBeenCalledTimes(3);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  expect(f.bench.job(job.id).calibration).toMatchObject({ phase: "done", calibrated: false });
});

it("allows explicit later CPU rescore without erasing a failed acceptance budget", async () => {
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await f.firstScores(job.id);
  const current = f.store.getJob(job.id);
  if (!current) throw new Error("missing job");
  f.store.putJob({ ...current, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  await f.bench.enforceCalibrationBudgets();
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  const selected = f.store.trials(job.id)[0];
  if (!selected) throw new Error("missing trial");
  f.bench.rescore(job.id, { trials: [selected.id] });
  await expect.poll(() => f.store.getTrial(selected.id)?.state).toBe("verifying");
  f.finish(f.store.getTrial(selected.id)?.verifyRunId ?? null);
  await expect.poll(() => f.store.getTrial(selected.id)?.state).toBe("done");
  expect(f.store.getTrial(selected.id)?.outcome?.evaluation).toBe("valid");
  expect(f.solve).toHaveBeenCalledTimes(1);
  expect(f.bench.job(job.id).calibration?.calibrated).toBe(false);
  expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeTruthy();
});

it("keeps a mismatched automatic rescore failed after a matching manual rescore", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture();
  const success = { score: 1, maxScore: 1, invalid: false, issues: [] };
  f.score.mockResolvedValue(success);
  const job = await f.bench.calibrate(f.request);
  await f.firstScores(job.id);
  const selected = f.store.trials(job.id)[0];
  if (!selected) throw new Error("missing trial");
  f.score.mockResolvedValueOnce({ ...success, score: 0 });
  f.finish(selected.verifyRunId);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  const before = f.bench.job(job.id).calibration;
  expect(before?.calibrated).toBe(false);
  expect(before?.checks.find((c) => c.name === "acceptance budget")?.result).toBe("passed");

  vi.setSystemTime(Date.now() + 60 * 60_000);
  f.bench.rescore(job.id, { trials: [selected.id] });
  await expect.poll(() => f.store.getTrial(selected.id)?.state).toBe("verifying");
  f.finish(f.store.getTrial(selected.id)?.verifyRunId ?? null);
  await expect.poll(() => f.store.getTrial(selected.id)?.state).toBe("done");

  const final = f.bench.job(job.id);
  expect(final.trials[0]?.history.map((s) => s.outcome.score)).toEqual([1, 0]);
  expect(final.trials[0]?.outcome?.score).toBe(1);
  expect(final.calibration).toMatchObject({
    phase: "done",
    calibrated: false,
    budget: before?.budget,
  });
  expect(
    final.calibration?.checks.find((c) => c.name === "requested rescore completed")?.result,
  ).toBe("failed");
});

it("cancels a Run linked after expiry and keeps cleanup pending until its stop is confirmed", async () => {
  const f = fixture();
  const submit = f.submit.getMockImplementation();
  if (!submit) throw new Error("missing synthetic submission");
  let release: (() => void) | undefined;
  f.submit.mockImplementation(async (...args) => {
    const run = await submit(...args);
    f.store.putRun({ ...run, state: "starting" });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return run;
  });
  f.cancel.mockImplementation(async (id) => {
    const run = f.store.getRun(id);
    if (!run) throw new Error("missing synthetic starting Run");
    const stopping = { ...run, stopRequested: "cancel" as const };
    f.store.putRun(stopping);
    f.runs.emit("change", { run: stopping });
    return stopping;
  });
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  const current = f.store.getJob(job.id);
  if (!current) throw new Error("missing job");
  f.store.putJob({ ...current, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  await f.bench.enforceCalibrationBudgets();
  await setImmediate();
  release?.();
  await setImmediate();
  await setImmediate();
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(
    f.store.trials(job.id).every((t) => t.state !== "done" || t.outcome?.cleanup === "pending"),
  ).toBe(true);
  expect(f.bench.job(job.id).calibration?.phase).not.toBe("done");
  expect(f.store.getJob(job.id)?.endedAt).toBeNull();
  f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null, "cancelled");
  await expect
    .poll(() => f.store.trials(job.id).every((t) => t.outcome?.cleanup === "done"))
    .toBe(true);
  expect(
    f.store.trials(job.id).every((t) => t.state === "done" && t.outcome?.cleanup === "done"),
  ).toBe(true);
  expect(f.store.listRuns({ limit: 100 }).every((r) => r.state === "cancelled")).toBe(true);
  await expect.poll(() => f.store.getJob(job.id)?.endedAt).toBeTruthy();
});

it.each([0, 10_001])(
  "honors an expired budget before scheduling with %i newer jobs",
  async (newer) => {
    const f = fixture();
    const job = await f.bench.calibrate(f.request);
    await setImmediate();
    f.bench.stop();
    f.store.putJob({
      ...(f.store.getJob(job.id) as typeof job),
      createdAt: new Date(Date.now() - 21 * 60_000).toISOString(),
    });
    addNewerHistory(f.store, newer);
    const recovered = new BenchService(f.deps);
    const active = fixtures[0];
    if (!active) throw new Error("missing active fixture");
    active.bench = recovered;
    await recovered.enforceCalibrationBudgets();
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeTruthy();
    recovered.start();
    await setImmediate();
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(recovered.job(job.id).calibration).toMatchObject({ phase: "done", calibrated: false });
  },
);

it("preserves publication after recovering a cancelled policy job during startup", async () => {
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
  f.bench.stop();
  f.store.putJob({ ...job, state: "cancelled" });
  const write = vi.spyOn(f.store, "addReport").mockImplementation(() => {
    throw new Error("offline");
  });
  const recovered = new BenchService(f.deps);
  const active = fixtures[0];
  if (!active) throw new Error("missing fixture");
  active.bench = recovered;
  await recovered.enforceCalibrationBudgets();
  await expect.poll(() => f.store.hasOpenTrials(job.id)).toBe(false);
  expect(f.store.getJob(job.id)?.reportDue).toEqual({ reason: "cancelled" });
  write.mockRestore();
  recovered.start();
  expect(recovered.report(job.id)).toMatchObject({ revision: 1, reason: "cancelled" });
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("restores an older calibration timer after restart", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  f.bench.stop();
  addNewerHistory(f.store);
  const recovered = new BenchService(f.deps);
  const active = fixtures[0];
  if (!active) throw new Error("missing active fixture");
  active.bench = recovered;
  await recovered.enforceCalibrationBudgets();
  expect(f.cancel).not.toHaveBeenCalled();
  recovered.start();
  await setImmediate();
  await vi.advanceTimersByTimeAsync(20 * 60_000 + 1);
  await setImmediate();
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(f.submit).toHaveBeenCalledTimes(1);
  expect(f.store.getJob(job.id)).toMatchObject({
    state: "cancelled",
    calibrationExpiredAt: expect.any(String),
  });
});

it("restores an older ordinary calibration's completion without launching disabled rescore", () => {
  const f = fixture();
  const createdAt = new Date().toISOString();
  f.store.putJob(
    BenchJob.parse({
      id: "old-calibration",
      spec: {
        benchmark: "synthetic",
        methods: [{ name: "empty", agent: "empty" }],
        calibration: { rescore: false },
      },
      state: "done",
      createdAt,
      endedAt: createdAt,
    }),
  );
  addNewerHistory(f.store);
  f.bench.start();
  expect(f.store.getJob("old-calibration")?.rescore).toEqual({ state: "done", note: "disabled" });
  f.bench.stop();
  f.bench.start();
  expect(f.store.getJob("old-calibration")?.rescore).toEqual({ state: "done", note: "disabled" });
  expect(f.submit).not.toHaveBeenCalled();
});

function interruptAfterRun(f: ReturnType<typeof fixture>) {
  const submit = f.submit.getMockImplementation();
  if (!submit) throw new Error("missing synthetic submission");
  f.submit.mockImplementationOnce(async (spec) => {
    await submit(spec);
    f.bench.stop();
    throw new Error("synthetic shutdown after persisting the Run but before Trial linkage");
  });
  return submit;
}

it("stops an older cancelled evaluation's unlinked solve before scheduling newer jobs", async () => {
  const f = fixture();
  const submit = interruptAfterRun(f);
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  const run = f.store.listRuns({ limit: 10 })[0];
  if (!run) throw new Error("missing durable synthetic Run");
  expect(f.store.trials(job.id).every((t) => !t.solveRunId)).toBe(true);
  const other = await submit({ ...run.spec, tags: { ...run.spec.tags, job: "another-job" } });
  f.store.putJob({ ...job, state: "cancelled", spec: { ...job.spec, calibration: undefined } });
  addNewerHistory(f.store);
  const recovered = new BenchService(f.deps);
  const active = fixtures[0];
  if (!active) throw new Error("missing active fixture");
  active.bench = recovered;
  await recovered.enforceCalibrationBudgets();
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(run.id);
  expect(f.store.getRun(run.id)).toMatchObject({ state: "cancelled", cleanup: "done" });
  expect(f.store.getRun(other.id)?.state).toBe("queued");
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("cancels an unlinked durable solve on restart and waits for its cleanup without touching another job", async () => {
  const f = fixture();
  const submit = interruptAfterRun(f);
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  const run = f.store.listRuns({ limit: 10 })[0];
  if (!run) throw new Error("missing durable synthetic Run");
  expect(f.store.trials(job.id).every((t) => t.state === "pending" && !t.solveRunId)).toBe(true);
  const other = await submit({ ...run.spec, tags: { ...run.spec.tags, job: "another-job" } });
  f.cancel.mockImplementation(async (id) => {
    // Finish the queue pass before staging cleanup controlled by finish() below.
    await f.runs.tick();
    const stopping = { ...(f.store.getRun(id) as Run), state: "cancelled" as const };
    f.store.putRun(stopping);
    f.runs.emit("change", { run: stopping });
    return stopping;
  });
  f.store.putJob({ ...job, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  const recovered = new BenchService(f.deps);
  const active = fixtures[0];
  if (!active) throw new Error("missing fixture");
  active.bench = recovered;
  await recovered.enforceCalibrationBudgets();
  recovered.start();
  await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "done")).toBe(true);
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(run.id);
  expect(f.store.getRun(run.id)).toMatchObject({ state: "cancelled", cleanup: "pending" });
  expect(f.store.getRun(other.id)).toMatchObject({ state: "queued", lease: null });
  expect(recovered.job(job.id).calibration).toMatchObject({
    phase: "rescoring",
    calibrated: false,
  });
  expect(f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBeUndefined();
  f.finish(run.id, "cancelled");
  await expect.poll(() => recovered.job(job.id).calibration?.phase).toBe("done");
  expect(recovered.job(job.id).calibration?.calibrated).toBe(false);
  expect(f.submit).toHaveBeenCalledTimes(1);
});

it("cancels a durable CPU verifier whose Trial linkage was interrupted", async () => {
  const f = fixture();
  const job = await f.bench.calibrate({ ...f.request, rescore: false });
  await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
  f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null);
  await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "verifying")).toBe(true);
  const trial = f.store.trials(job.id)[0];
  if (!trial?.verifyRunId) throw new Error("missing synthetic verifier");
  const verifier = trial.verifyRunId;
  f.bench.stop();
  f.store.putTrial({ ...trial, state: "solving", verifyRunId: null });
  f.store.putJob({ ...job, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  const recovered = new BenchService(f.deps);
  const active = fixtures[0];
  if (!active) throw new Error("missing fixture");
  active.bench = recovered;
  await recovered.enforceCalibrationBudgets();
  recovered.start();
  await expect.poll(() => recovered.job(job.id).calibration?.phase).toBe("done");
  expect(f.store.getRun(verifier)?.state).toBe("cancelled");
  expect(f.cancel).toHaveBeenCalledTimes(2);
  expect(f.submit).toHaveBeenCalledTimes(3);
});

it.each(["pending", "failed"] as const)(
  "gates automatic rescoring on publication for %s cleanup",
  async (cleanup) => {
    const f = fixture();
    const job = await f.bench.calibrate(f.request);
    await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
    f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null);
    await expect
      .poll(() => f.store.trials(job.id).every((t) => t.state === "verifying"))
      .toBe(true);
    const original = f.store.getRun(f.store.trials(job.id)[0]?.verifyRunId ?? "");
    if (!original) throw new Error("missing original verifier");
    const pending = {
      ...original,
      state: "succeeded" as const,
      cleanup,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };
    f.store.putRun(pending);
    f.runs.emit("change", { run: pending });
    f.finish(f.store.trials(job.id)[1]?.verifyRunId ?? null);
    if (cleanup === "pending") {
      await expect.poll(() => f.store.getJob(job.id)?.reportDue?.reason).toBe("finished");
      expect(f.bench.report(job.id)).toBeNull();
      expect(f.store.trials(job.id)[0]?.history).toHaveLength(0);
      expect(f.submit).toHaveBeenCalledTimes(3);
      f.finish(original.id);
    }
    await expect.poll(() => f.store.trials(job.id)[0]?.history.length).toBe(1);
    await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("verifying");
    f.finish(f.store.trials(job.id)[0]?.verifyRunId ?? null);
    await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "done")).toBe(true);
    if (cleanup === "pending") {
      await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
      expect(f.bench.reports(job.id).map((r) => r.reason)).toEqual(["finished", "rescore"]);
      expect(f.submit).toHaveBeenCalledTimes(4);
      return;
    }
    const report = f.bench.job(job.id).calibration;
    expect(report).toMatchObject({ phase: "rescoring", calibrated: false });
    expect(report?.checks.find((c) => c.name === "cleanup confirmed")?.result).not.toBe("passed");
    await expect.poll(() => f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBeTruthy();
    expect(f.store.getJob(job.id)?.rescore?.state).toBe("done");
    // The report must also distrust an old completion marker from before this fix.
    const current = f.store.getJob(job.id);
    if (!current) throw new Error("missing job");
    f.store.putJob({
      ...current,
      calibrationExecutionEndedAt: undefined,
      rescore: { state: "done" },
    });
    expect(f.bench.job(job.id).calibration).toMatchObject({
      phase: "rescoring",
      calibrated: false,
    });
    f.store.putJob(current);
    f.finish(original.id);
    await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
    expect(f.bench.job(job.id).calibration?.calibrated).toBe(true);
    expect(f.store.trials(job.id)[0]?.history[0]?.outcome.cleanup).toBe(cleanup);
    expect(f.submit).toHaveBeenCalledTimes(4);
  },
);

it.each([false, true])(
  "keeps the budget during automatic rescore planning (legacy marker: %s)",
  async (legacy) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.spyOn(sessions, "loadRunAgentTranscript").mockResolvedValue(null);
    vi.spyOn(sessions, "runAgentFailure").mockResolvedValue(null);
    const f = fixture();
    let calls = 0;
    let release: ((r: Awaited<ReturnType<AdapterClient["verify"]>>) => void) | undefined;
    vi.mocked(AdapterClient.prototype.verify).mockImplementation(async () => {
      if (++calls === 3)
        return new Promise((resolve) => {
          release = resolve;
        });
      return {
        spec: { image: "synthetic", command: ["true"], resources: { gpus: 0 } },
        issues: [],
      };
    });
    const job = await f.bench.calibrate(f.request);
    await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
    f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null);
    await expect
      .poll(() => f.store.trials(job.id).every((t) => t.state === "verifying"))
      .toBe(true);
    for (const t of f.store.trials(job.id)) f.finish(t.verifyRunId);
    await expect.poll(() => calls).toBe(3);
    await setImmediate();
    expect(f.store.getJob(job.id)?.rescore?.state).toBe("started");
    expect(f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBeUndefined();
    if (legacy) {
      const current = f.store.getJob(job.id);
      if (!current) throw new Error("missing job");
      f.store.putJob({ ...current, rescore: { state: "done" } });
    }
    vi.setSystemTime(Date.now() + 21 * 60_000);
    await f.bench.enforceCalibrationBudgets();
    release?.({
      spec: { image: "synthetic", command: ["true"], resources: { gpus: 0 } },
      issues: [],
    });
    await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
    expect(f.store.getJob(job.id)?.state).toBe("cancelled");
    expect(f.bench.job(job.id).calibration?.calibrated).toBe(false);
    expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeTruthy();
    expect(f.submit).toHaveBeenCalledTimes(3);
  },
);

it.each([false, true])(
  "keeps on-time acceptance while final verifier cleanup crosses the deadline (restart: %s)",
  async (restart) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fixture();
    const job = await f.bench.calibrate(f.request);
    await expect.poll(() => f.store.trials(job.id).every((t) => t.state === "solving")).toBe(true);
    f.finish(f.store.trials(job.id)[0]?.solveRunId ?? null);
    await expect
      .poll(() => f.store.trials(job.id).every((t) => t.state === "verifying"))
      .toBe(true);
    for (const t of f.store.trials(job.id)) f.finish(t.verifyRunId);
    await expect.poll(() => f.store.trials(job.id)[0]?.history.length).toBe(1);
    await expect.poll(() => f.store.trials(job.id)[0]?.state).toBe("verifying");
    const original = f.store.getRun(f.store.trials(job.id)[0]?.verifyRunId ?? "");
    if (!original) throw new Error("missing final verifier");
    const pending = {
      ...original,
      state: "succeeded" as const,
      cleanup: "pending" as const,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
    };
    f.store.putRun(pending);
    f.runs.emit("change", { run: pending });
    await expect.poll(() => f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBeTruthy();
    const executionEndedAt = f.store.getJob(job.id)?.calibrationExecutionEndedAt;
    expect(f.bench.job(job.id).calibration).toMatchObject({
      phase: "rescoring",
      calibrated: false,
      budget: { executionEndedAt },
    });
    expect(
      f.bench.job(job.id).calibration?.checks.find((c) => c.name === "acceptance budget")?.result,
    ).toBe("passed");
    let bench = f.bench;
    vi.setSystemTime(Date.now() + 21 * 60_000);
    if (restart) {
      bench.stop();
      bench = new BenchService(f.deps);
      const active = fixtures[0];
      if (!active) throw new Error("missing fixture");
      active.bench = bench;
    }
    await bench.enforceCalibrationBudgets();
    if (restart) bench.start();
    expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeUndefined();
    expect(f.store.getJob(job.id)?.state).toBe("done");
    expect(bench.job(job.id).calibration?.phase).toBe("rescoring");
    const cleaned = { ...pending, cleanup: "done" as const };
    f.store.putRun(cleaned);
    f.runs.emit("change", { run: cleaned });
    await expect.poll(() => bench.job(job.id).calibration?.phase).toBe("done");
    expect(bench.job(job.id).calibration?.calibrated).toBe(true);
    expect(f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBe(executionEndedAt);
    expect(Date.parse(f.store.getJob(job.id)?.endedAt ?? "")).toBeGreaterThan(
      Date.parse(executionEndedAt ?? ""),
    );
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.submit).toHaveBeenCalledTimes(4);
  },
);

it("restores legacy completion from execution timestamps and keeps later manual CPU rescore outside that budget", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await f.firstScores(job.id);
  f.finish(f.store.trials(job.id)[0]?.verifyRunId ?? null);
  await expect.poll(() => f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBeTruthy();
  const current = f.store.getJob(job.id);
  if (!current) throw new Error("missing job");
  const expectedEnd = current.calibrationExecutionEndedAt;
  vi.setSystemTime(Date.now() + 21 * 60_000);
  f.store.putJob({
    ...current,
    calibrationExecutionEndedAt: undefined,
    endedAt: new Date().toISOString(),
  });
  await f.bench.enforceCalibrationBudgets();
  expect(f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBe(expectedEnd);
  expect(f.store.getJob(job.id)?.calibrationExpiredAt).toBeUndefined();
  const selected = f.store.trials(job.id)[0];
  if (!selected) throw new Error("missing trial");
  f.bench.rescore(job.id, { trials: [selected.id] });
  await expect.poll(() => f.store.getTrial(selected.id)?.state).toBe("verifying");
  await f.bench.enforceCalibrationBudgets();
  f.finish(f.store.getTrial(selected.id)?.verifyRunId ?? null);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  expect(f.bench.job(job.id).calibration?.calibrated).toBe(true);
  expect(f.store.getJob(job.id)?.calibrationExecutionEndedAt).toBe(expectedEnd);
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.solve).toHaveBeenCalledTimes(1);
});

it("distinguishes active rescoring from cleanup when resuming a policy check", async () => {
  vi.useFakeTimers();
  const report = CalibrationReport.parse({
    benchmark: "synthetic",
    job: "job",
    tasks: ["task"],
    methods: ["policy"],
    seeds: 1,
    phase: "rescoring",
    checks: [],
    calibrated: false,
    mode: "policy",
    policyRef: "synthetic",
    samples: 2,
    budget: {
      minutes: 20,
      deadlineAt: "2026-11-06T00:20:00.000Z",
      executionEndedAt: "2026-11-06T00:01:00.000Z",
    },
    createdAt: "2026-11-06T00:00:00.000Z",
    endedAt: null,
    source: null,
  });
  const client = {
    benchCalibrate: vi.fn().mockResolvedValue({ id: "job" }),
    benchJob: vi
      .fn()
      .mockResolvedValueOnce({ calibration: report, trials: [{ state: "verifying" }] })
      .mockResolvedValueOnce({ calibration: report, trials: [{ state: "done" }] })
      .mockResolvedValueOnce({ calibration: { ...report, phase: "done", calibrated: true } }),
  };
  const progress = vi.fn();
  const waiting = calibrate(async () => client as unknown as OrbitClient, "synthetic", {
    policyRef: "synthetic",
    samplePlan: plan(),
    waitMin: 1,
    progress,
  });
  await vi.advanceTimersByTimeAsync(6000);
  expect((await waiting).calibrated).toBe(true);
  expect(progress).toHaveBeenCalledWith("rescoring from saved evidence");
  expect(progress).toHaveBeenCalledWith("execution finished; waiting for resource cleanup");
  expect(client.benchJob).toHaveBeenCalledTimes(3);
});

it("stops the selected rescore when the budget expires after the job initially ended", async () => {
  const f = fixture();
  const job = await f.bench.calibrate(f.request);
  await f.firstScores(job.id);
  expect(f.store.getJob(job.id)?.state).toBe("done");
  const old = f.store.getJob(job.id);
  if (!old) throw new Error("missing job");
  f.store.putJob({ ...old, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  await f.bench.enforceCalibrationBudgets();
  await setImmediate();
  expect(f.cancel).toHaveBeenCalledTimes(1);
  await expect.poll(() => f.bench.job(job.id).calibration?.phase).toBe("done");
  expect(f.store.trials(job.id)[0]?.history[0]?.outcome.evaluation).toBe("valid");
  expect(f.bench.job(job.id).calibration).toMatchObject({ phase: "done", calibrated: false });
});

it("does not launch a model after adapter planning returns past the deadline", async () => {
  const f = fixture();
  let release: ((value: Awaited<ReturnType<AdapterClient["solve"]>>) => void) | undefined;
  f.solve.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const job = await f.bench.calibrate(f.request);
  await setImmediate();
  const current = f.store.getJob(job.id);
  if (!current) throw new Error("missing job");
  f.store.putJob({ ...current, createdAt: new Date(Date.now() - 21 * 60_000).toISOString() });
  await f.bench.enforceCalibrationBudgets();
  release?.({ spec: { image: "synthetic", command: ["true"] }, issues: [] });
  await setImmediate();
  expect(f.submit).not.toHaveBeenCalled();
  expect(f.bench.job(job.id).calibration?.calibrated).toBe(false);
});

it("reuses policy calibration request IDs before resolving a changed policy setup", async () => {
  const f = fixture();
  const requestId = "00000000-0000-4000-8000-000000000069";
  const input = { ...f.request, requestId };
  const [first, again] = await Promise.all([f.bench.calibrate(input), f.bench.calibrate(input)]);
  expect(again.id).toBe(first.id);
  expect(first.submission?.requestId).toBe(requestId);
  await expect(f.bench.calibrate({ ...input, budgetMin: 2 })).rejects.toThrow(
    "different evaluation request",
  );
});

it("keeps generated CLI recovery IDs in errors and rejects empty explicit IDs", async () => {
  const benchCalibrate = vi.fn().mockRejectedValue(new Error("Explicit lost response"));
  const client = { benchCalibrate } as unknown as OrbitClient;
  const progress = vi.fn();
  await expect(calibrate(async () => client, "fixture", { waitMin: 1, progress })).rejects.toThrow(
    /Calibration request [0-9a-f-]{36}.*orbit bench submission/s,
  );
  const requestId = benchCalibrate.mock.calls[0]?.[0].requestId;
  expect(progress).toHaveBeenCalledWith(`Calibration request ${requestId}`);
  const command = new Command();
  const connect = vi.fn(async () => client);
  registerBench(command, connect, vi.fn());
  await expect(
    command.parseAsync(["bench", "calibrate", "fixture", "--request-id", "", "--json"], {
      from: "user",
    }),
  ).rejects.toThrow();
  expect(connect).not.toHaveBeenCalled();
  expect(benchCalibrate).toHaveBeenCalledTimes(1);
});
