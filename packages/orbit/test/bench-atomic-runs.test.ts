// Real Run admission and SQLite restart. Adapter replies, dispatch and container cleanup are doubles.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { AdapterClient } from "../src/bench/library/adapter-client.ts";
import { preparationBundle } from "../src/bench/library/preparation-recipes.ts";
import { BenchmarkRegistry } from "../src/bench/library/registry.ts";
import { BenchService } from "../src/bench/service.ts";
import { buildReport } from "../src/bench/summary.ts";
import { ensureHome, orbitPaths } from "../src/config/paths.ts";
import {
  AdapterRunSpec,
  BenchJob,
  Benchmark,
  type DoctorCheck,
  type Run,
  type RunSpec,
  Trial,
} from "../src/contracts/index.ts";
import * as docker from "../src/executor/docker.ts";
import { pinInput } from "../src/lib/input-pins.ts";
import * as cleanupRuns from "../src/runs/cleanup.ts";
import { holdsInference } from "../src/runs/placement.ts";
import { RunService } from "../src/runs/service.ts";
import { prepareRunOutput } from "../src/runs/submission.ts";
import { Store } from "../src/store/index.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const spec = { image: "synthetic/not-executed", command: ["true"] };
const at = new Date().toISOString();
const job = BenchJob.parse({
  id: "job",
  spec: { benchmark: "fixture", tasks: ["task"], methods: [{ name: "m", agent: "empty" }] },
  state: "running",
  createdAt: at,
  endedAt: null,
});
const trial = Trial.parse({
  id: "job.1",
  jobId: job.id,
  task: "task",
  method: "m",
  seed: 1,
  state: "pending",
  solveRunId: null,
  verifyRunId: null,
  outcome: null,
  createdAt: at,
  endedAt: null,
});

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "orbit-atomic-run-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const paths = orbitPaths({ ORBIT_HOME: home });
  ensureHome(paths);
  const registry = new BenchmarkRegistry(paths.benchmarks);
  registry.put({ name: job.spec.benchmark, adapter: "manifest", path: home });
  const solve = vi.spyOn(AdapterClient.prototype, "solve").mockResolvedValue({ spec, issues: [] });
  vi.spyOn(docker, "removeContainer").mockResolvedValue(true);
  const verify = vi
    .spyOn(AdapterClient.prototype, "verify")
    .mockResolvedValue({ spec, issues: [] });

  async function boot() {
    const store = new Store(paths.db);
    const runs = new RunService({ store, paths, probe: vi.fn() });
    vi.spyOn(runs, "tick").mockResolvedValue();
    const preflight = vi
      .spyOn(runs as unknown as { preflight(spec: RunSpec): Promise<DoctorCheck[]> }, "preflight")
      .mockResolvedValue([]);
    const bench = new BenchService({ store, paths, runs, registry, self: [process.execPath] });
    cleanup.push(async () => {
      bench.stop();
      await runs.stop();
      store.close();
    });
    return { store, runs, bench, preflight };
  }
  const first = await boot();
  first.store.putJob(job);
  first.store.putTrial(trial);
  return {
    ...first,
    paths,
    solve,
    verify,
    restart: async () => {
      await cleanup.pop()?.();
      const next = await boot();
      await next.bench.enforceCalibrationBudgets();
      return next;
    },
  };
}

function succeed(run: Run) {
  return {
    ...run,
    state: "succeeded" as const,
    cleanup: "done" as const,
    exitCode: 0,
    startedAt: at,
    endedAt: at,
  };
}

it("recovers and cancels a legacy solve behind 100,000 newer active Runs", async () => {
  const f = await fixture();
  const solve = await f.runs.submit({
    ...spec,
    group: "bench-job",
    tags: { job: job.id, trial: trial.id, phase: "solve" },
  });
  // A different job can share the same user-visible group. Neither its position nor its
  // trial tag should make it eligible for this cancellation.
  const newer = {
    ...solve,
    createdAt: "2100-01-01T00:00:00.000Z",
    spec: { ...spec, group: "bench-job", tags: { job: "other", trial: trial.id, phase: "solve" } },
  };
  f.store.db
    .prepare(
      `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 100000)
     INSERT INTO runs(id, state, grp, created_at, doc)
     SELECT 'new-'||n, 'queued', 'bench-job', ?, json_set(?, '$.id', 'new-'||n) FROM seq`,
    )
    .run(newer.createdAt, JSON.stringify(newer));
  const recovered = await f.restart();
  const cancel = vi.spyOn(recovered.runs, "cancel");
  await recovered.bench.cancel(job.id);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(solve.id);
  await expect.poll(() => recovered.store.getTrial(trial.id)?.solveRunId).toBe(solve.id);
  expect(recovered.store.getRun(solve.id)?.state).toBe("cancelled");
  expect(recovered.store.getRun("new-1")?.state).toBe("queued");
  expect(f.solve).not.toHaveBeenCalled();
}, 20_000);

it("cancels legacy verifiers without decoding the entire completed Trial history", async () => {
  const f = await fixture();
  const submit = (owner: string) =>
    f.runs.submit({
      ...spec,
      group: "bench-job",
      tags: { job: job.id, trial: owner, phase: "verify" },
    });
  const archived = await submit("finished");
  const legacy = await submit("finished");
  const manual = await submit("rescore");
  const outcome = {
    execution: "succeeded",
    evaluation: "valid" as const,
    score: 1,
    maxScore: 1,
    issues: [],
    cleanup: "done" as const,
    review: null,
  };
  const done = { ...trial, state: "done" as const, outcome, endedAt: at };
  const scoring = { verifyRunId: archived.id, outcome, endedAt: at };
  f.store.tx(() => {
    for (let i = 0; i < 256; i++) f.store.putTrial({ ...done, id: `history-${i}` });
    f.store.putTrial({ ...done, id: "finished", history: [{ ...scoring, automaticRetry: true }] });
    f.store.putTrial({ ...done, id: "rescore", history: [{ ...scoring, verifyRunId: null }] });
  });
  const reads = vi.spyOn(f.store, "trials");
  const cancel = vi.spyOn(f.runs, "cancel");
  const cancelling = f.bench.cancel(job.id);
  // Report publication may read all Trials after the stop requests are issued.
  const readsBeforeStop = reads.mock.calls.length;
  await cancelling;
  expect(cancel).toHaveBeenCalledExactlyOnceWith(legacy.id);
  expect(f.store.getRun(legacy.id)?.state).toBe("cancelled");
  expect(f.store.getRun(archived.id)).toMatchObject({ state: "queued", stopRequested: null });
  expect(f.store.getRun(manual.id)).toMatchObject({ state: "queued", stopRequested: null });
  expect(readsBeforeStop).toBe(0);
});

it("keeps every attempt and verifier across timeline pages with identical submission times", async () => {
  const f = await fixture();
  const solve = succeed(
    await f.runs.submit({ ...spec, group: "bench-job", tags: { job: job.id, phase: "solve" } }),
  );
  f.store.tx(() => {
    f.store.putRun(solve);
    for (let n = 0; n < 513; n++)
      f.store.putRun({
        ...solve,
        id: `v-${n}`,
        spec: { ...solve.spec, tags: { job: job.id, phase: "verify" } },
      });
  });
  const scoring = {
    execution: "succeeded",
    evaluation: "valid",
    score: 1,
    maxScore: 1,
    issues: [],
    cleanup: "done",
  };
  f.store.putTrial(
    Trial.parse({
      ...trial,
      solveRunId: solve.id,
      verifyRunId: "v-512",
      state: "done",
      endedAt: at,
      outcome: scoring,
      priorAttempts: [{ solveRunId: null, verifyRunId: "v-0", history: [], outcome: scoring }],
      history: Array.from({ length: 511 }, (_, i) => ({
        verifyRunId: `v-${i + 1}`,
        endedAt: at,
        outcome: scoring,
      })),
    }),
  );
  f.store.addEvent("v-256", "leased", "fixture");
  const list = vi.spyOn(f.runs, "storeList");
  const timeline = f.bench.timeline(job.id);
  expect(list).not.toHaveBeenCalled();
  expect(timeline.runs).toHaveLength(514);
  expect(new Set(timeline.runs.map((r) => r.runId)).size).toBe(514);
  expect(timeline.runs.every((r) => r.trials[0] === trial.id)).toBe(true);
  expect(timeline.runs.find((r) => r.runId === "v-256")?.at.leased).toBeTruthy();
});

it("keeps reports, links, events and artifacts on Job rollback, then reports cleanup failures", async () => {
  const f = await fixture();
  const solve = succeed(await f.runs.submit(spec));
  const verify = succeed(await f.runs.submit(spec));
  const done = { ...job, state: "done" as const, endedAt: at };
  const finished = Trial.parse({
    ...trial,
    state: "done",
    endedAt: at,
    solveRunId: solve.id,
    verifyRunId: verify.id,
    outcome: {
      execution: "succeeded",
      evaluation: "valid",
      score: 1,
      maxScore: 1,
      cleanup: "done",
      issues: [],
    },
  });
  const removeImage = vi.spyOn(docker, "removeCheckpoint").mockRejectedValue(new Error("busy"));
  solve.checkpoint = {
    state: "ready",
    imageId: "saved",
    sizeBytes: 3,
    session: null,
    createdAt: at,
    reason: null,
  };
  for (const run of [solve, verify]) f.store.putRun(run);
  f.store.putJob(done);
  f.store.putTrial(finished);
  f.store.addReport(buildReport(done, [finished], "finished", 1, at, (id) => f.runs.get(id)));
  prepareRunOutput(f.runs.dirs(solve.id));
  const answer = join(f.runs.dirs(solve.id).output, "answer");
  const staging = join(f.paths.bench, done.id);
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  writeFileSync(answer, "result");
  const deleted = vi.fn();
  f.runs.on("deleted", deleted);
  f.store.db.exec(
    "CREATE TEMP TRIGGER inject BEFORE DELETE ON bench_jobs BEGIN SELECT RAISE(ABORT, 'delete failed'); END",
  );
  await expect(f.bench.deleteJob(done.id)).rejects.toThrow("delete failed");
  expect(deleted).not.toHaveBeenCalled();
  expect(removeImage).not.toHaveBeenCalled();
  const recovered = await f.restart();
  expect(recovered.store.getJob(done.id)?.state).toBe("done");
  expect(recovered.store.latestReport(done.id)?.deliverable).toBe(true);
  for (const run of [solve, verify]) {
    expect(recovered.store.getRun(run.id)).not.toBeNull();
    expect(recovered.store.trialsByRun(run.id)).toEqual([finished]);
    expect(recovered.store.events(run.id)).toHaveLength(1);
  }
  expect(existsSync(staging)).toBe(true);
  expect(existsSync(answer)).toBe(true);
  const remove = cleanupRuns.removeDir;
  vi.spyOn(cleanupRuns, "removeDir").mockImplementation(async (...args) => {
    if (args[1].id === solve.id) throw new Error("file busy");
    return remove(...args);
  });
  const result = await recovered.bench.deleteJob(done.id);
  const tag = `orbit-checkpoint/${solve.id}:saved`;
  expect(removeImage).toHaveBeenCalledExactlyOnceWith(tag, "saved");
  expect(result.leftovers).toEqual([tag, recovered.runs.dirs(solve.id).root]);
  expect(existsSync(answer)).toBe(true);
  expect(existsSync(staging)).toBe(false);
  expect(existsSync(recovered.runs.dirs(verify.id).root)).toBe(false);
  expect(recovered.store.latestReport(done.id)).toBeNull();
  expect(recovered.store.getJob(done.id)).toBeNull();
  expect(recovered.store.listRuns()).toEqual([]);
  expect(recovered.store.trials(done.id)).toEqual([]);
  expect(recovered.store.events(solve.id)).toEqual([]);
  expect(recovered.store.trialsByRun(solve.id)).toEqual([]);
});

it("commits each Trial link before notification and survives loss of both submission replies", async () => {
  const f = await fixture();
  const links: string[][] = [];
  f.runs.on("change", ({ run, event }) => {
    if (event?.kind !== "submitted") return;
    links.push(f.store.trialsByRun(run.id).map((t) => t.state));
    throw new Error("lost acknowledgement");
  });
  f.bench.start();
  await expect.poll(() => links).toEqual([["solving"]]);
  const [solve] = f.runs.storeList({});
  if (!solve) throw new Error("solve missing");
  const done = succeed(solve);
  f.store.putRun(done);
  f.runs.emit("change", { run: done });
  await expect.poll(() => links).toEqual([["solving"], ["verifying"]]);
  const recovered = await f.restart();
  recovered.bench.start();
  await setImmediate();
  const saved = recovered.store.getTrial(trial.id);
  expect(saved).toMatchObject({ state: "verifying", solveRunId: solve.id });
  expect(recovered.store.getRun(saved?.verifyRunId ?? "")?.spec.tags.phase).toBe("verify");
  expect(recovered.runs.storeList({})).toHaveLength(2);
  expect(f.solve).toHaveBeenCalledTimes(1);
  expect(f.verify).toHaveBeenCalledTimes(1);
});

it("preserves the Job's scheduling hints on both Runs without exposing them to the adapter", async () => {
  const f = await fixture();
  const workload = {
    chain: "run-1",
    batch: "r1",
    solveMs: 900,
    verifyMs: 100,
    next: { gapMs: 600, workMs: 3000, probability: 0.25 },
  };
  expect(AdapterRunSpec.safeParse({ ...spec, workload }).success).toBe(false);
  f.store.putJob({ ...job, spec: { ...job.spec, workload } });
  f.bench.start();
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("solving");
  const [solve] = f.runs.storeList({});
  if (!solve) throw new Error("solve missing");
  expect(solve.spec).toMatchObject({ workload, priority: 0 });
  const done = succeed(solve);
  f.store.putRun(done);
  f.runs.emit("change", { run: done });
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("verifying");
  expect(f.verify.mock.calls[0]?.[1].run.spec).not.toHaveProperty("workload");
  const verifyId = f.store.getTrial(trial.id)?.verifyRunId;
  expect(f.store.getRun(verifyId ?? "")?.spec).toMatchObject({ workload, priority: 1 });
});

it.each(["bundled", "external", "unpinned", "credentials", "wrong command", "wrong runtime"])(
  "only certifies a pinned independent SWE verifier (%s), including after restart",
  async (mode) => {
    const f = await fixture();
    const root = join(preparationBundle(), "examples/bench-adapters/swebench");
    const adapter = join(root, "adapter.py");
    const runtime = join(root, "runtime.py");
    const shared = [await pinInput(adapter), await pinInput(runtime)] as const;
    f.store.putJob({
      ...job,
      benchmarkSnapshot: Benchmark.parse({
        name: job.spec.benchmark,
        path: root,
        adapter: mode === "external" ? "/elsewhere/swebench/adapter.py" : adapter,
        passEnv: mode === "credentials" ? ["JUDGE"] : [],
        createdAt: at,
        updatedAt: at,
      }),
      benchmarkContent: {
        shared: mode === "unpinned" ? [shared[0]] : [...shared],
        digest: shared[0].digest,
        tasks: {},
      },
    });
    f.verify.mockResolvedValue({
      spec: {
        ...spec,
        command: mode === "wrong command" ? ["true"] : ["python", "/adapter/runtime.py", "verify"],
        mounts: [
          {
            source: mode === "wrong runtime" ? "/elsewhere/runtime.py" : runtime,
            target: "/adapter/runtime.py",
            mode: "ro",
          },
        ],
      },
      issues: [],
    });
    f.bench.start();
    await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("solving");
    const [solve] = f.runs.storeList({});
    if (!solve) throw new Error("solve missing");
    expect(holdsInference(solve)).toBe(true);
    const done = succeed(solve);
    f.store.putRun(done);
    f.runs.emit("change", { run: done });
    await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("verifying");
    const recovered = await f.restart();
    const verify = recovered.store.getRun(recovered.store.getTrial(trial.id)?.verifyRunId ?? "");
    if (!verify) throw new Error("verify missing");
    expect(holdsInference(verify)).toBe(mode !== "bundled");
    expect(verify.spec).not.toHaveProperty("inferenceFree");
    if (mode === "bundled") {
      const score = vi.spyOn(AdapterClient.prototype, "score").mockResolvedValue({
        score: 1,
        maxScore: 1,
        issues: [],
        invalid: false,
      });
      recovered.store.putRun(succeed(verify));
      recovered.bench.start();
      await expect.poll(() => recovered.store.getTrial(trial.id)?.state).toBe("done");
      expect(score).toHaveBeenCalledOnce();
      expect(score.mock.calls[0]?.[2].run).not.toHaveProperty("inferenceFree");
    }
    const copy = { ...verify.spec, inferenceFree: true };
    const submitted = await recovered.runs.submit(copy);
    expect(submitted).not.toHaveProperty("inferenceFree");
    expect(holdsInference(submitted)).toBe(true);
  },
);

it("rolls back the Run, event and Trial link if the linkage write fails before commit", async () => {
  const f = await fixture();
  let id = "";
  const put = f.store.putTrial.bind(f.store);
  vi.spyOn(f.store, "putTrial").mockImplementation((row) => {
    put(row);
    if (row.solveRunId) {
      id = row.solveRunId;
      throw new Error("interrupted before commit");
    }
  });
  const changed = vi.fn();
  f.runs.on("change", changed);
  f.bench.start();
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
  expect(id).not.toBe("");
  expect(f.store.getTrial(trial.id)).toMatchObject({
    solveRunId: null,
    outcome: { evaluation: "invalid" },
  });
  expect(f.runs.storeList({})).toEqual([]);
  expect(f.runs.events(id)).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
  expect(existsSync(f.runs.dirs(id).root)).toBe(false);
});

it("submits into the Job's current folder after a move during preflight", async () => {
  const f = await fixture();
  f.preflight.mockImplementationOnce(async () => {
    f.bench.move([job.id], "archive");
    return [];
  });
  f.bench.start();
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("solving");
  expect(f.runs.storeList({})[0]?.folder).toBe("archive");
});

it("does not admit a Run when a cancellation commits during async preflight", async () => {
  const f = await fixture();
  const gate = Promise.withResolvers<DoctorCheck[]>();
  f.preflight.mockReturnValueOnce(gate.promise);
  f.bench.start();
  await expect.poll(() => f.preflight.mock.calls.length).toBe(1);
  await f.bench.cancel(job.id);
  gate.resolve([]);
  await expect.poll(() => f.store.getTrial(trial.id)?.state).toBe("done");
  expect(f.store.getTrial(trial.id)).toMatchObject({
    solveRunId: null,
    outcome: { evaluation: "unknown" },
  });
  expect(f.runs.storeList({})).toEqual([]);
});

it.each(["legacy", "cancelled", "rescore"])(
  "recovers a lone pending verifier (%s)",
  async (mode) => {
    const f = await fixture();
    const tags = { job: job.id, trial: trial.id, bench: job.spec.benchmark };
    const submit = (phase: string) =>
      f.runs.submit({ ...spec, group: "bench-job", tags: { ...tags, phase } });
    const solve = succeed(await submit("solve"));
    f.store.putRun(solve);
    const verify = await submit("verify");
    if (mode !== "legacy") f.store.putJob({ ...job, state: "cancelled", endedAt: at });
    f.store.putTrial(
      Trial.parse({
        ...trial,
        solveRunId: solve.id,
        state: mode === "legacy" ? "solving" : "verifying",
        verifyRunId: mode === "legacy" ? null : verify.id,
        history:
          mode === "rescore"
            ? [
                {
                  verifyRunId: null,
                  endedAt: at,
                  outcome: {
                    execution: "succeeded",
                    evaluation: "valid",
                    score: 1,
                    maxScore: 1,
                    issues: [],
                    cleanup: "done",
                  },
                },
              ]
            : [],
      }),
    );
    const recovered = await f.restart();
    expect(recovered.store.getRun(verify.id)?.state).toBe(
      mode === "cancelled" ? "cancelled" : "queued",
    );
    recovered.bench.start();
    await setImmediate();
    expect(recovered.store.getTrial(trial.id)?.verifyRunId).toBe(verify.id);
    expect(recovered.runs.storeList({})).toHaveLength(2);
    expect(f.verify).not.toHaveBeenCalled();
  },
);
