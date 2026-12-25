import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify } from "../src/bench/classify.ts";
import {
  buildReport,
  compareJobs,
  officialValue,
  planDigest,
  sameResults,
  summarize,
} from "../src/bench/summary.ts";
import { formatCompare } from "../src/cli/bench-format.ts";
import { orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchCompare,
  BenchJob,
  MetricSpec,
  OfficialRule,
  OfficialValue,
  Outcome,
  type ReportEntry,
  Run,
  ScoreResult,
  Trial,
} from "../src/contracts/index.ts";
import { formatOfficialCoverage } from "../src/contracts/metrics.ts";
import { Store } from "../src/store/index.ts";

const home = mkdtempSync(join(tmpdir(), "orbit-reports-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const at = "2026-01-01T00:00:00Z";
const outcome = (evaluation: Outcome["evaluation"], score: number | null, extra = {}) =>
  Outcome.parse({
    execution: "succeeded",
    evaluation,
    score,
    maxScore: 1,
    issues: [],
    cleanup: "done",
    ...extra,
  });
const trial = (id: string, task: string, seed: number, o: Outcome | null, method = "m") =>
  Trial.parse({
    id,
    jobId: "job",
    task,
    method,
    seed,
    state: o ? "done" : "solving",
    solveRunId: `${id}-solve`,
    verifyRunId: null,
    outcome: o,
    createdAt: at,
    endedAt: o ? at : null,
  });
const job = (official?: object) =>
  BenchJob.parse({
    id: "job",
    spec: { benchmark: "b", tasks: ["a", "b"], methods: [{ name: "m", agent: "empty" }], seeds: 2 },
    ...(official ? { official } : {}),
    state: "done",
    createdAt: at,
    endedAt: at,
  });

it("does not pair seed jobs across different or unresolved input versions", () => {
  const make = (id: string, digest?: string): BenchJob => ({
    ...job(),
    id,
    ...(digest
      ? { benchmarkContent: { digest, shared: [], tasks: {} } }
      : { benchmarkContentIssue: "missing" }),
  });
  const a = make("a", "1");
  const compare = (left: BenchJob, right: BenchJob) =>
    compareJobs([
      { job: left, trials: [trial("l", "a", 1, outcome("valid", 0))] },
      { job: right, trials: [trial("r", "a", 1, outcome("valid", 100))] },
    ]).stats.score;
  expect(compare(a, make("b", "1"))?.pairedTasks).toBe(1);
  for (const [left, right] of [
    [a, make("b", "2")],
    [a, job()],
    [make("x"), make("y")],
  ] as const) {
    expect(planDigest(left)).not.toBe(planDigest(right));
    const stats = compare(left, right);
    expect(stats?.pairedTasks).toBe(0);
    expect(Object.values(stats?.columns ?? {})[1]?.diff).toBeNull();
  }
});

it("does not pair a sparse metric collected from different seeds of the same task", () => {
  const setup = (id: string, seed: number) => ({
    job: { ...job(), id, metrics: [MetricSpec.parse({ name: "steps", label: "Steps" })] },
    trials: [1, 2].map((i) =>
      trial(`${id}-${i}`, "a", i, outcome("valid", 1, i === seed ? { metrics: { steps: i } } : {})),
    ),
  });
  const { stats } = compareJobs([setup("left", 1), setup("right", 2)]);
  expect(stats.score?.pairedTasks).toBe(1);
  expect(stats.steps).toMatchObject({
    pairedTasks: 0,
    pairedTaskIds: [],
    columns: { "right/m": { all: { mean: 2 }, paired: null, diff: null } },
  });
});

it("requires a shared content digest to pair the same task ID across benchmarks", () => {
  const a = job(),
    b = job();
  b.id = "other";
  b.spec.benchmark = "different";
  const compare = () =>
    compareJobs([
      { job: a, trials: [trial("l", "a", 1, outcome("valid", 0))] },
      { job: b, trials: [trial("r", "a", 1, outcome("valid", 1))] },
    ]);
  const c = compare();
  expect(c.stats.score).toMatchObject({
    pairedTaskIds: [],
    pairedTasks: 0,
    columns: { "other/m": { all: { mean: 100 }, paired: null, diff: null } },
  });
  expect(formatCompare(c)).toContain("Different benchmarks");
  a.benchmarkContent = b.benchmarkContent = { digest: "same", shared: [], tasks: {} };
  expect(compare().stats.score?.columns["other/m"]?.diff?.mean).toBe(100);
});

it("keeps original units and omits pairing when metric units or directions conflict", () => {
  const setup = (id: string, unit: string, higherIsBetter: boolean, latency: number) => ({
    job: {
      ...job(),
      id,
      metrics: [
        MetricSpec.parse({
          name: "latency",
          label: "Latency",
          unit,
          higherIsBetter,
          primary: true,
        }),
      ],
    },
    trials: [trial(id, "a", 1, outcome("valid", 1, { metrics: { latency } }))],
  });
  const a = setup("a", "s", false, 1);
  const c = BenchCompare.parse(compareJobs([a, setup("b", "ms", false, 1000)]));
  expect(c.stats.latency).toMatchObject({
    pairedTaskIds: [],
    pairedTasks: 0,
    unpairedReason: "Metric units differ across jobs.",
    columns: {
      "a/m": { all: { mean: 1 }, paired: null, diff: null },
      "b/m": { all: { mean: 1000 }, paired: null, diff: null },
    },
  });
  expect(c.stats.score?.pairedTasks).toBe(1);
  const text = formatCompare(c);
  expect(text).toContain("Metric units differ");
  expect(text).toContain("1 s");
  expect(text).toContain("1000 ms");
  expect(text).not.toContain("999");
  const reversed = compareJobs([a, setup("b", "s", true, 2)]);
  expect(reversed.stats.latency?.unpairedReason).toContain("directions");
  expect(reversed.stats.latency?.columns["b/m"]?.diff).toBeNull();
  const compatible = compareJobs([a, setup("b", "s", false, 2)]);
  expect(compatible.stats.latency?.columns["b/m"]?.diff?.mean).toBe(1);
  const legacy = formatCompare({ ...compatible, jobs: undefined });
  expect(legacy).toContain("Missing evaluation metadata");
  expect(legacy).not.toContain("2 s");
  expect(legacy).not.toContain("Δ vs");
});

it("keeps both results when a display name matches another job ID in either order", () => {
  const original = job(),
    named = job();
  named.id = "other";
  named.spec.name = original.id;
  const left = { job: named, trials: [trial("l", "a", 1, outcome("valid", 0))] };
  const right = { job: original, trials: [trial("r", "a", 1, outcome("valid", 1))] };
  for (const inputs of [
    [left, right],
    [right, left],
  ]) {
    const c = compareJobs(inputs);
    expect(c.columns.map((x) => x.key)).toEqual(inputs.map((x) => `${x.job.id}/m`));
    expect(c.rows[0]?.values.score).toEqual({ "job/m": 100, "other/m": 0 });
    expect(c.rows[0]?.counts).toEqual({ "job/m": "1/1", "other/m": "1/1" });
    expect(c.stats.score?.columns["job/m"]?.all?.mean).toBe(100);
    expect(c.stats.score?.columns["other/m"]?.all?.mean).toBe(0);
  }
});

describe("official aggregation", () => {
  const e = (
    task: string,
    evaluation: ReportEntry["evaluation"],
    value: number | null,
  ): ReportEntry => ({
    trial: `${task}-${evaluation}`,
    sample: `${task}#1`,
    task,
    seed: 1,
    solveRunId: null,
    verifyRunId: null,
    evaluation,
    value,
  });

  it("pools samples or averages tasks, and counts errors only when the rule says so", () => {
    // Two batches: 1/1 and 1/9 successes. Batch mean 55.6%, pooled episode rate 20%.
    const entries = [
      e("x", "valid", 100),
      ...Array.from({ length: 9 }, (_, i) => e("y", "valid", i === 0 ? 100 : 0)),
    ];
    const pooled = OfficialRule.parse({ name: "r", errors: "exclude", unit: "sample" });
    const byTask = OfficialRule.parse({ name: "r", errors: "exclude", unit: "task" });
    expect(officialValue(entries, pooled, "score").value).toBeCloseTo(20);
    expect(officialValue(entries, byTask, "score").value).toBeCloseTo(55.556, 2);
  });

  it("puts invalid samples in the denominator for `fail` and marks missing ones partial", () => {
    const entries = [
      e("x", "valid", 100),
      e("x", "valid", 100),
      e("x", "invalid", null),
      e("x", "pending", null),
    ];
    const fail = OfficialRule.parse({ name: "vla", errors: "fail", unit: "sample" });
    const exclude = OfficialRule.parse({ name: "r", errors: "exclude", unit: "sample" });
    expect(officialValue(entries, fail, "score")).toEqual({
      metric: "score",
      value: 200 / 3,
      samples: 3,
      planned: 4,
      excluded: 0,
      missing: 1,
      partial: true,
    });
    expect(officialValue(entries, exclude, "score").value).toBe(100);
  });

  it("marks excluded or missing metric values partial even after every trial finishes", () => {
    const rule = OfficialRule.parse({ name: "r", errors: "exclude", unit: "sample" });
    const entries = [e("x", "valid", 100), e("x", "invalid", null), e("y", "valid", null)];
    const value = officialValue(entries, rule, "score");
    expect(value).toEqual({
      metric: "score",
      value: 100,
      samples: 1,
      planned: 3,
      excluded: 2,
      missing: 0,
      partial: true,
    });
    expect(formatOfficialCoverage(value, entries.length)).toBe("1/3 scored, 2 excluded, partial");
    const legacy = OfficialValue.parse({
      metric: "score",
      value: 100,
      samples: 1,
      missing: 0,
      partial: false,
    });
    expect(formatOfficialCoverage(legacy, entries.length)).toBe("1/3 scored, 2 excluded, partial");
  });

  it("is declared by the adapter and appears next to Orbit's view in the summary", () => {
    const reply = AdapterTasksResponse.parse({
      tasks: [],
      official: { name: "vla-eval", version: "1", errors: "fail", unit: "sample" },
    });
    expect(reply.official?.failValue).toBe(0);
    const ts = [
      trial("1", "a", 1, outcome("valid", 1)),
      trial("2", "a", 2, outcome("invalid", null)),
    ];
    const [s] = summarize(["m"], ts, [], reply.official);
    expect(s?.metrics.score?.mean).toBe(100);
    expect(s?.official?.value).toBe(50);
    expect(summarize(["m"], ts)[0]?.official).toBeUndefined();
  });
});

describe("reports", () => {
  it("lists every planned sample with the attempt used, counts and both views", () => {
    const ts = [
      trial("1", "a", 1, outcome("valid", 1)),
      trial("2", "a", 2, outcome("invalid", null, { failure: "scorer_error" })),
      trial("3", "b", 1, outcome("unknown", null)),
      trial("4", "b", 2, null),
    ];
    const r = buildReport(
      job({ name: "o", errors: "fail", unit: "sample" }),
      ts,
      "finished",
      1,
      at,
    );
    const m = r.methods[0];
    expect(m).toMatchObject({
      planned: 4,
      completed: 3,
      valid: 1,
      invalid: 1,
      unknown: 1,
      missing: 2,
    });
    expect(m?.failures).toEqual({ scorer_error: 1 });
    expect(m?.entries.map((x) => [x.sample, x.evaluation, x.solveRunId])).toEqual([
      ["a#1", "valid", "1-solve"],
      ["a#2", "invalid", "2-solve"],
      ["b#1", "unknown", "3-solve"],
      ["b#2", "pending", "4-solve"],
    ]);
    expect(m?.orbit?.mean).toBe(100);
    expect(m?.official).toMatchObject({ value: 50, samples: 2, missing: 2, partial: true });
    expect(r.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("changes the plan digest when tasks or seeds are added, not when results change", () => {
    const a = job();
    expect(planDigest(a)).toBe(planDigest({ spec: { ...a.spec, tasks: ["b", "a"] } }));
    expect(planDigest(a)).not.toBe(planDigest({ spec: { ...a.spec, tasks: ["a", "b", "c"] } }));
    expect(planDigest(a)).not.toBe(
      planDigest({ spec: { ...a.spec, seeds: 3, samplePlan: undefined, batchSize: undefined } }),
    );
  });

  it("stores revisions append-only and treats unchanged results as the same report", () => {
    const store = new Store(orbitPaths({ ORBIT_HOME: home }).db);
    const ts = [trial("1", "a", 1, outcome("valid", 1))];
    const r1 = buildReport(job(), ts, "finished", 1, at);
    store.addReport(r1);
    expect(() => store.addReport(r1)).toThrow();
    expect(sameResults(r1, buildReport(job(), ts, "rescore", 2, "later"))).toBe(true);
    const rescored = [trial("1", "a", 1, outcome("valid", 0))];
    const r2 = buildReport(job(), rescored, "rescore", 2, at);
    expect(sameResults(r1, r2)).toBe(false);
    store.addReport(r2);
    expect(
      store.reports("job").map((r) => [r.revision, r.reason, r.methods[0]?.orbit?.mean]),
    ).toEqual([
      [1, "finished", 100],
      [2, "rescore", 0],
    ]);
    store.deleteJob("job");
    expect(store.reports("job")).toEqual([]);
    store.close();
  });
});

describe("report adoption", () => {
  it("tracks attempts and scorings independently, including pre-launch failures", () => {
    const t = trial("one", "a", 1, outcome("invalid", null, { failure: "infra" }));
    t.solveRunId = null;
    const original = buildReport(job(), [t], "finished", 1, at, () => null);
    expect(original.methods[0]?.entries[0]).toMatchObject({
      attempt: 1,
      scoring: 1,
      evaluation: "invalid",
      failure: "infra",
      cleanup: "done",
    });
    expect(original.deliverable).toBe(true);
    t.priorAttempts = [{ solveRunId: null, verifyRunId: null, outcome: t.outcome, history: [] }];
    const retried = buildReport(job(), [t], "consolidate", 2, at, () => null);
    expect(sameResults(original, retried)).toBe(false);
    t.history = [{ verifyRunId: null, outcome: outcome("invalid", null), endedAt: at }];
    const rescored = buildReport(job(), [t], "rescore", 3, at, () => null);
    expect(rescored.methods[0]).toMatchObject({
      planned: 1,
      invalid: 1,
      entries: [{ attempt: 2, scoring: 2 }],
      costs: [],
    });
    expect(sameResults(retried, rescored)).toBe(false);
    const legacy = structuredClone(rescored);
    delete legacy.deliverable;
    for (const e of legacy.methods[0]?.entries ?? []) {
      delete e.attempt;
      delete e.scoring;
      delete e.cleanup;
      delete e.verdict;
    }
    expect(sameResults(legacy, rescored)).toBe(true);
    expect(sameResults(rescored, legacy)).toBe(true);
  });

  it("distinguishes method, sample, failure, metrics and review even at the same primary value", () => {
    const t = trial(
      "one",
      "a",
      1,
      outcome("valid", 1, {
        metrics: { latency: 3 },
        review: { details: { grader: "first" } },
      }),
    );
    const before = buildReport(job(), [t], "finished", 1, at);
    const next = () => buildReport(job(), [t], "rescore", 2, at);
    const changed = next();
    if (!changed.methods[0]) throw new Error("fixture");
    changed.methods[0].method = "other";
    expect(sameResults(before, changed)).toBe(false);
    t.seed = 2;
    expect(sameResults(before, next())).toBe(false);
    t.seed = 1;
    if (!t.outcome?.metrics || !t.outcome.review) throw new Error("fixture");
    t.outcome.metrics.latency = 4;
    expect(before.methods[0]?.entries[0]?.verdict?.metrics?.latency).toBe(3);
    expect(sameResults(before, next())).toBe(false);
    t.outcome.metrics.latency = 3;
    t.outcome.review.details.grader = "second";
    expect(sameResults(before, next())).toBe(false);
    t.outcome = outcome("invalid", null, { failure: "scorer_error" });
    const rejected = next();
    t.outcome.failure = "infra";
    expect(sameResults(rejected, next())).toBe(false);
  });
});

describe("failure kinds", () => {
  const run = (over: object) =>
    Run.parse({
      id: "r",
      spec: { image: "img", command: ["x"] },
      state: "succeeded",
      reason: null,
      exitCode: 0,
      node: "n",
      image: "img",
      containerId: null,
      lease: null,
      code: null,
      cleanup: "done",
      note: "",
      createdAt: at,
      startedAt: at,
      endedAt: at,
      ...over,
    });

  it("waits for every adopted Run even if another is missing or failed", () => {
    const t = trial("one", "a", 1, outcome("valid", 1));
    t.verifyRunId = "verify";
    const report = (solve: Run | null, verify: Run | null) =>
      buildReport(job(), [t], "finished", 1, at, (id) => (id === t.solveRunId ? solve : verify));
    const done = run({});
    const failed = run({ cleanup: "failed" });
    const pending = run({ cleanup: "pending" });
    const complete = report(done, done);
    expect(complete.deliverable).toBe(true);
    for (const [solve, verify, expected] of [
      [done, null, "missing"],
      [null, done, "missing"],
      [failed, done, "failed"],
      [done, failed, "failed"],
      [pending, null, "pending"],
      [failed, pending, "pending"],
      [done, run({ state: "running" }), "pending"],
    ] as const) {
      const r = report(solve, verify);
      expect(r.methods[0]?.entries[0]).toMatchObject({ cleanup: expected, evaluation: "valid" });
      expect(r.deliverable).toBe(false);
      expect(sameResults(complete, r)).toBe(false);
    }
  });

  it("records why a trial is invalid and keeps the adapter's kind and episode", () => {
    expect(classify(run({ startedAt: null, state: "failed" }), null, null).failure).toBe("infra");
    const verify = run({ id: "v" });
    const bad = ScoreResult.parse({
      score: null,
      invalid: true,
      failure: "judge_unavailable",
      episode: { steps: 12, truncated: true, endedBy: "step_limit" },
    });
    const o = classify(run({}), verify, bad);
    expect(o).toMatchObject({ evaluation: "invalid", failure: "judge_unavailable" });
    expect(o.episode).toEqual({ steps: 12, truncated: true, endedBy: "step_limit" });
    expect(classify(run({}), verify, ScoreResult.parse({ score: null })).failure).toBe(
      "scorer_error",
    );
    const ok = classify(run({}), verify, ScoreResult.parse({ score: 1, failure: "infra" }));
    expect(ok.evaluation).toBe("valid");
    expect(ok.failure).toBeUndefined();
    const oom = run({
      state: "failed",
      exitCode: 137,
      usage: {
        samples: 1,
        peakMemGB: 4,
        peakCpus: 1,
        meanCpus: 1,
        peakGpuMemGB: null,
        oomKills: 1,
        oomKilled: true,
      },
    });
    expect(classify(oom, verify, ScoreResult.parse({ score: 1 })).failure).toBe("budget_exceeded");
  });
});

describe("immutable solve-cost evidence", () => {
  it("freezes shared and prior attempts, preserving unknown records and copied token values", () => {
    const j = job();
    const a = trial("first", "a", 1, outcome("valid", 1));
    a.solveRunId = "shared";
    a.priorAttempts = [
      { solveRunId: "missing-prior", verifyRunId: null, outcome: null, history: [] },
    ];
    const b = trial("second", "b", 1, outcome("valid", 1));
    b.solveRunId = "shared";
    const run = Run.parse({
      id: "shared",
      spec: { backend: "process", command: ["true"] },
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
      endedAt: "2026-01-01T00:00:10Z",
      tokens: {
        input: 10,
        output: 5,
        cachedInput: 0,
        cacheWrite: 0,
        reasoning: 0,
        calls: 1,
        source: "session",
      },
    });
    const lookup = (id: string) => (id === run.id ? run : null);
    const first = buildReport(j, [a, b], "finished", 1, at, lookup);
    expect(first.methods[0]?.costs).toEqual([
      { run: "missing-prior", tasks: ["a"], complete: true, wallSeconds: null, tokens: null },
      { run: "shared", tasks: ["a", "b"], complete: true, wallSeconds: 10, tokens: run.tokens },
    ]);
    if (!run.tokens) throw new Error("missing fixture tokens");
    run.tokens.input = 999;
    expect(first.methods[0]?.costs?.[1]?.tokens?.input).toBe(10);
    expect(first.methods[0]?.entries[0]?.tokens?.input).toBe(10);
    const next = buildReport(j, [a, b], "rescore", 2, at, lookup);
    expect(first.methods[0]?.costs).not.toEqual(next.methods[0]?.costs);
    expect(sameResults(first, next)).toBe(true);
    expect(first.deliverable).toBe(true);
    expect(first.methods[0]?.entries[0]?.attempt).toBe(2);
    run.endedAt = "2025-01-01T00:00:00Z";
    expect(
      buildReport(j, [a], "rescore", 3, at, lookup).methods[0]?.costs?.find(
        (c) => c.run === "shared",
      )?.wallSeconds,
    ).toBeNull();
    a.batch = {
      index: 0,
      plan: {
        version: 1,
        id: "fixture-batch",
        attemptId: "fixture-attempt",
        method: "m",
        randomness: "service",
        members: [
          { trialId: "outside", sampleRef: `sha256:${"a".repeat(64)}`, episodeId: "outside" },
        ],
        digest: `sha256:${"b".repeat(64)}`,
      },
    };
    expect(
      buildReport(j, [a], "rescore", 4, at, lookup).methods[0]?.costs?.find(
        (c) => c.run === "shared",
      )?.complete,
    ).toBe(false);
  });
});
