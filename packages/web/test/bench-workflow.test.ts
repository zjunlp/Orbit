import { assert, describe, expect, it } from "vitest";
import { compareJobs } from "../../orbit/src/bench/summary.ts";
import { type BenchCompare, BenchJob, Trial } from "../../orbit/src/contracts/index.ts";
import {
  availablePair,
  changedRows,
  comparisonChange,
  comparisonPair,
  conditionDifferences,
  jobConditions,
  pairQuery,
  withBaseline,
} from "../src/pages/bench/conditions.ts";
import { filterResults, reviewRows } from "../src/pages/bench/inspection.ts";

const job = (id = "fixture") =>
  BenchJob.parse({
    id,
    spec: {
      benchmark: "fixture",
      tasks: ["a", "b"],
      methods: [
        { name: "baseline", agent: "empty" },
        { name: "candidate", agent: "empty" },
      ],
    },
    resources: null,
    source: null,
    state: "done",
    createdAt: "2026-11-02T00:00:00Z",
    endedAt: null,
    capabilities: {
      kind: "browser",
      methods: ["empty"],
      conditions: { Observation: "Screenshot" },
      scoreKind: "binary",
      rescore: "evidence",
    },
    benchmarkSnapshot: {
      name: "fixture",
      adapter: "/fixture/adapter",
      path: "/fixture/tasks",
      config: { mode: "coord", steps: "20" },
      createdAt: "",
      updatedAt: "",
    },
  });
function trial(task: string, method: string, score: number, evaluation = "valid") {
  return Trial.parse({
    id: `${task}.${method}`,
    jobId: "fixture",
    task,
    method,
    seed: 1,
    state: "done",
    solveRunId: null,
    verifyRunId: null,
    issues: [],
    outcome: {
      score,
      maxScore: 1,
      evaluation,
      execution: "succeeded",
      cleanup: "done",
      issues: [],
    },
    createdAt: "",
    endedAt: "",
  });
}

describe("GUI evaluation workflow", () => {
  it("resolves legacy keys and preserves the other side when a setup is removed", () => {
    const columns = compareJobs([{ job: job(), trials: [] }]).columns;
    const [first, second] = columns;
    assert(first && second);
    const linked = new URLSearchParams("baseline=candidate&target=baseline");
    expect(comparisonPair(columns, linked)).toEqual({ baseline: second, target: first });
    expect(pairQuery(second, first)).toMatchObject({
      baseline: null,
      target: null,
      baselineJob: "fixture",
      baselineMethod: "candidate",
      targetJob: "fixture",
      targetMethod: "baseline",
    });
    const replacement = { ...first, key: "other", jobId: "other" };
    expect(availablePair([first, replacement], second, first)).toEqual({
      baseline: replacement,
      target: first,
    });
    expect(availablePair([first], second, first)).toEqual({ baseline: first, target: undefined });
    for (const invalid of [
      "target=missing",
      "baselineJob=fixture",
      "target=baseline&baseline=baseline",
    ]) {
      expect(comparisonPair(columns, new URLSearchParams(invalid))).toBeNull();
    }
  });
  it("separates valid task failure from invalid evidence and scalar scores", () => {
    const j = job(),
      zero = trial("a", "baseline", 0),
      invalid = trial("a", "candidate", 0, "invalid");
    const active = {
      ...zero,
      id: "pending",
      task: "b",
      state: "verifying" as const,
      outcome: null,
    };
    const rows = reviewRows(j, [zero, invalid, active], "score");
    const matching = (filter: string) => filterResults(rows, j, filter).map((r) => r.id);
    expect(matching("unfinished")).toEqual([zero.id]);
    expect(matching("issues")).toEqual([invalid.id]);
    expect(matching("active")).toEqual([active.id]);
    if (j.capabilities) j.capabilities.scoreKind = "scalar";
    expect(matching("unfinished")).toEqual([]);
  });
  it("uses saved conditions, treats missing legacy settings as unknown, and ignores object key order", () => {
    const a = job(),
      b = job("other");
    if (b.benchmarkSnapshot) b.benchmarkSnapshot.config = { steps: "20", mode: "coord" };
    expect(conditionDifferences([a, b])).toEqual([]);
    if (b.benchmarkSnapshot) b.benchmarkSnapshot.config.mode = "bid";
    expect(conditionDifferences([a, b])).toContain("Environment settings");
    delete b.benchmarkSnapshot;
    expect(jobConditions(b)["Environment settings"]).toBe("Not recorded");
    b.spec.seeds = 2;
    expect(conditionDifferences([a, b])).toContain("Repetitions");
  });
  it("changes baseline using the same paired difference calculation and retains coverage", () => {
    const c = compareJobs([
      {
        job: job(),
        trials: [
          trial("a", "baseline", 0),
          trial("a", "candidate", 1),
          trial("b", "baseline", 1),
          trial("b", "candidate", 1),
        ],
      },
    ]);
    expect(c.stats.score?.columns.candidate?.diff?.mean).toBe(50);
    const rebased = withBaseline(c, "candidate");
    expect(rebased.columns[0]?.key).toBe("candidate");
    expect(rebased.stats.score?.columns.baseline?.diff?.mean).toBe(-50);
    expect(rebased.stats.score?.columns.candidate?.diff).toBeNull();
    expect(rebased.stats.score?.pairedTasks).toBe(2);
    expect(rebased.stats.score?.columns.baseline?.all).toEqual(
      c.stats.score?.columns.baseline?.all,
    );
    expect(withBaseline(c, "missing")).toBe(c);
  });
  it("filters differences according to metric direction without treating missing results as zero", () => {
    expect(comparisonChange(0, 1, true)).toBe("improved");
    expect(comparisonChange(0, 1, false)).toBe("regressed");
    expect(comparisonChange(0, 0, true)).toBe("unchanged");
    expect(comparisonChange(null, 0, true)).toBe("unavailable");
    expect(comparisonChange(0, 1, true, false)).toBe("unavailable");
  });
  it("waits for legacy job definitions before reporting paired differences", () => {
    const c = compareJobs(
      ["left", "right"].map((id) => ({
        job: job(id),
        trials: [trial("a", "baseline", 0), trial("a", "candidate", 1)],
      })),
    );
    const legacy = { ...c, jobs: undefined };
    const pending = withBaseline(legacy, "right/candidate");
    expect(pending.stats.score?.unpairedReason).toContain("Missing evaluation metadata");
    expect(pending.stats.score?.columns["left/baseline"]?.diff).toBeNull();
    expect(withBaseline(legacy, "", c.jobs?.slice(0, 1)).stats.score?.pairedTasks).toBe(0);
    expect(withBaseline(legacy, "", c.jobs).stats.score?.pairedTasks).toBe(1);
  });
  it("keeps incompatible comparisons unpaired after changing the baseline", () => {
    const a = job("left"),
      b = job("right");
    b.spec.benchmark = "other";
    const c = compareJobs(
      [a, b].map((job) => ({
        job,
        trials: [trial("a", "baseline", 0), trial("a", "candidate", 1)],
      })),
    );
    const rebased = withBaseline(c, "right/candidate");
    expect(rebased.columns[0]?.key).toBe("right/candidate");
    expect(rebased.stats.score?.unpairedReason).toContain("Different benchmarks");
    expect(rebased.stats.score?.columns["left/baseline"]?.diff).toBeNull();
    expect(
      changedRows(
        rebased,
        { name: "score", higherIsBetter: true },
        "right/candidate",
        "left/baseline",
        "regressed",
      ),
    ).toEqual([]);
  });
  it("lists tasks the daemon could not pair as unavailable, not improved", () => {
    const c = {
      columns: [],
      metrics: [],
      rows: [{ task: "a", counts: {}, values: { score: { base: 0, cand: 1 } } }],
      stats: { score: { pairedTasks: 0, pairedTaskIds: [], columns: {} } },
    } as unknown as BenchCompare;
    const metric = { name: "score", higherIsBetter: true };
    expect(changedRows(c, metric, "base", "cand", "improved")).toEqual([]);
    expect(changedRows(c, metric, "base", "cand", "unavailable")).toHaveLength(1);
    const legacy = {
      ...c,
      stats: { score: { pairedTasks: 1, columns: {} } },
    } as unknown as BenchCompare;
    expect(changedRows(legacy, metric, "base", "cand", "improved")).toHaveLength(1);
  });
});
