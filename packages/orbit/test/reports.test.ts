import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { classify } from "../src/bench/classify.ts";
import {
  buildReport,
  officialValue,
  planDigest,
  sameReport,
  summarize,
} from "../src/bench/summary.ts";
import { orbitPaths } from "../src/config/paths.ts";
import {
  AdapterTasksResponse,
  BenchJob,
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

  const episode = (
    task: string,
    initial: number,
    environmentSeed = 0,
    value = 100,
    repetition = 0,
  ): ReportEntry => ({
    ...e(task, "valid", value),
    scene: {
      environmentSeed,
      initialStateId: String(initial),
      repetition,
      benchmarkProfile: "synthetic/1",
    },
  });

  it("distinguishes a completed selection from the required scene and repeat coverage", () => {
    const rule = OfficialRule.parse({
      name: "scope",
      unit: "task",
      errors: "exclude",
      coverage: { tasks: ["a", "b"], counts: { a: 1, b: 2 }, firstStates: true, repetitions: 2 },
    });
    const small = officialValue([episode("a", 0), episode("a", 0, 7)], rule, "score");
    const strict = OfficialRule.parse({
      ...rule,
      coverage: { ...rule.coverage, requireComplete: true },
    });
    expect(officialValue([episode("a", 0)], strict, "score").value).toBeNull();
    expect(small).toMatchObject({
      value: 100,
      planned: 2,
      samples: 2,
      required: 6,
      covered: 1,
      partial: true,
    });
    expect(formatOfficialCoverage(small, 2)).toContain("1/6 required, partial");
    const fixed = OfficialRule.parse({
      ...rule,
      coverage: { ...rule.coverage, environmentSeed: 42 },
    });
    expect(officialValue([episode("a", 0, 7)], fixed, "score").covered).toBe(0);
    expect(officialValue([episode("a", 0, 42)], fixed, "score").covered).toBe(1);
    const complete = [0, 1].flatMap((r) => [
      episode("a", 0, 0, 100, r),
      episode("b", 0, 0, 0, r),
      episode("b", 1, 0, 0, r),
    ]);
    expect(officialValue(complete, rule, "score")).toMatchObject({
      value: 50,
      covered: 6,
      partial: false,
    });
    expect(officialValue(complete, strict, "score").value).toBe(50);
    expect(officialValue([...complete.slice(1), episode("a", 2)], rule, "score")).toMatchObject({
      covered: 5,
      partial: true,
    });
  });

  it("uses a fixed public denominator, excluding held-out scenes without zeroing the ordinary mean", () => {
    const rule = OfficialRule.parse({
      name: "challenge",
      unit: "task",
      errors: "fail",
      coverage: { tasks: ["a", "b"], perTask: 2, firstStates: true, missingAsZero: true },
    });
    const entries = [episode("a", 0), episode("a", 2), episode("c", 0)];
    expect(officialValue(entries, rule, "score")).toMatchObject({
      value: 25,
      covered: 1,
      required: 4,
      samples: 1,
      excluded: 2,
      partial: true,
    });
    expect(officialValue(entries, { ...rule, coverage: undefined }, "score").value).toBe(100);
    const publicAndLocal = ["a", "b"].flatMap((task) => [0, 1, 2].map((i) => episode(task, i)));
    expect(officialValue(publicAndLocal, rule, "score")).toMatchObject({
      covered: 4,
      samples: 4,
      excluded: 2,
      planned: 6,
      partial: false,
      value: 100,
    });
  });

  it("reports distinct columns with an auxiliary metric and no invented overall score", () => {
    const rule = OfficialRule.parse({
      name: "groups",
      unit: "sample",
      errors: "exclude",
      groups: { a: "one", b: "two", c: "one" },
      groupOnly: true,
      groupMetric: "sel",
    });
    const entries = [
      { ...e("a", "valid", 100), secondary: 0.5 },
      { ...e("c", "valid", 0), secondary: 0 },
      e("b", "invalid", null),
    ];
    expect(OfficialValue.parse(officialValue(entries, rule, "score"))).toMatchObject({
      value: null,
      groups: {
        one: { value: 50, secondary: 0.25, samples: 2 },
        two: { value: null, secondary: null, samples: 0 },
      },
    });
  });

  it("combines paired quotas by ordinal, then weights dimensions and evaluation seeds equally", () => {
    const rule = OfficialRule.parse({
      name: "paired",
      unit: "sample",
      errors: "exclude",
      groups: { a: "general", b: "other", c: "other" },
      strata: { pairs: { a: "a_random" }, seeds: [0, 1], perTask: 2 },
    });
    const one = [
      episode("a", 0),
      episode("a_random", 0),
      episode("b", 0, 0, 0),
      episode("b", 1, 0, 0),
      episode("c", 1, 0, 0),
      episode("c", 0, 0, 0),
    ];
    const two = one.map((row) => episode(row.task, Number(row.scene?.initialStateId), 1, 0));
    expect(officialValue([...one, ...two], rule, "score")).toMatchObject({
      required: 12,
      partial: false,
      samples: 12,
      value: 25,
      bySeed: { 0: 50, 1: 0 },
      std: 25,
      groups: { general: { samples: 4, value: 50 }, other: { samples: 8, value: 0 } },
    });
    const reserve = episode("a_random", 3, 0, 0);
    expect(
      formatOfficialCoverage(officialValue([reserve, ...one, ...two], rule, "score"), 13),
    ).not.toContain("partial");
    expect(formatOfficialCoverage({ samples: 12, missing: 0 }, 13)).toContain("partial");
    const withSuccess = [...one, ...two].map((row) => ({
      ...row,
      secondary: row.task === "b" ? 1 : 0,
    }));
    const dual = { ...rule, groupMetric: "success_rate" };
    expect(officialValue([reserve, ...withSuccess], dual, "score")).toMatchObject({
      value: 25,
      secondary: 0.25,
      secondaryBySeed: { 0: 0.25, 1: 0.25 },
      secondaryStd: 0,
      groups: { other: { secondary: 0.5 } },
      partial: false,
    });
    const incomplete = withSuccess.map((row) =>
      row.task === "a_random" ? { ...row, secondary: null } : row,
    );
    expect(
      officialValue([{ ...reserve, secondary: 1 }, ...incomplete], dual, "score").secondary,
    ).toBeNull();
    expect(officialValue([reserve, ...one, ...two], rule, "score")).toMatchObject({
      samples: 12,
      value: 25,
      excluded: 1,
    });
    expect(officialValue([one[0] as ReportEntry, episode("a", 1)], rule, "score")).toMatchObject({
      samples: 0,
      value: null,
      partial: true,
    });
    expect(officialValue([one[0] as ReportEntry, reserve], rule, "score")).toMatchObject({
      samples: 2,
      value: 50,
      partial: true,
    });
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
    expect(sameReport(r1, buildReport(job(), ts, "rescore", 2, "later"))).toBe(true);
    const rescored = [trial("1", "a", 1, outcome("valid", 0))];
    const r2 = buildReport(job(), rescored, "rescore", 2, at);
    expect(sameReport(r1, r2)).toBe(false);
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
    expect(sameReport(first, next)).toBe(false);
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
