// Sample selection and pass/fail classification over report revisions (pure; no store or files).
import { describe, expect, it } from "vitest";
import { classify, entryClass, selectSamples } from "../src/bench/evidence/selection.ts";
import { buildReport, sameResults } from "../src/bench/summary.ts";
import { BenchJob, type Outcome, Trial } from "../src/contracts/index.ts";

const at = "2026-12-15T00:00:00.000Z";
const LATENCY = { name: "latency", label: "Latency", higherIsBetter: false, primary: true };
const outcome = (
  evaluation: Outcome["evaluation"],
  score: number | null,
  fields: Partial<Outcome> = {},
): Outcome => ({
  execution: "succeeded",
  evaluation,
  score,
  maxScore: 4,
  issues: [],
  cleanup: "done",
  review: null,
  ...fields,
});
const job = (metrics: BenchJob["metrics"] = []) =>
  BenchJob.parse({
    id: "job",
    spec: { benchmark: "b", tasks: ["t"], methods: [{ name: "m", agent: "empty" }] },
    metrics,
    state: "done",
    createdAt: at,
    endedAt: at,
  });
const trial = (task: string, o: Outcome | null, fields = {}) =>
  Trial.parse({
    id: `job.${task}`,
    jobId: "job",
    task,
    method: "m",
    seed: 1,
    state: o ? "done" : "pending",
    solveRunId: o ? `solve-${task}` : null,
    verifyRunId: null,
    outcome: o,
    createdAt: at,
    endedAt: at,
    ...fields,
  });
const four = () => [
  trial("full", outcome("valid", 4)),
  trial("partial", outcome("valid", 1)),
  trial("zero", outcome("valid", 0)),
  trial("infra", outcome("invalid", 0, { failure: "infra" })),
];
const filter = { methods: [], tasks: [], validOnly: false };
const tasks = (s: ReturnType<typeof selectSamples>) => s.samples.map((x) => x.entry.task);

describe("evidence sample selection", () => {
  it("puts only valid full scores in pass and valid partial or zero scores in fail", () => {
    const report = buildReport(job(), four(), "finished", 1, at);
    const pass = selectSamples(report, { ...filter, outcome: "pass" });
    const fail = selectSamples(report, { ...filter, outcome: "fail" });
    expect(tasks(pass)).toEqual(["full"]);
    expect(tasks(fail)).toEqual(["partial", "zero"]);
    expect(fail.excluded).toEqual({ outcome: 1, not_valid: 1 });
    expect(pass.planned).toBe(4);
    const valid = selectSamples(report, { ...filter, validOnly: true });
    expect(tasks(valid)).toEqual(["full", "partial", "zero"]);
    expect(valid.excluded).toEqual({ not_valid: 1 });
  });

  it("intersects method, task, trial and sample filters and reports why samples were left out", () => {
    const report = buildReport(job(), four(), "finished", 1, at);
    const s = selectSamples(report, {
      ...filter,
      tasks: ["full", "zero", "infra"],
      trials: ["job.full", "job.zero"],
      samples: ["zero#1"],
    });
    expect(tasks(s)).toEqual(["zero"]);
    expect(s.samples[0]?.position).toBe(3);
    expect(s.excluded).toEqual({ task: 1, trial: 1, sample: 1 });
    expect(selectSamples(report, { ...filter, methods: ["other"] }).excluded).toEqual({
      method: 4,
    });
  });

  it("never classifies invalid, unknown, pending or unscored results", () => {
    expect(classify(outcome("invalid", 4))).toBe("not_valid");
    expect(classify(outcome("unknown", null))).toBe("not_valid");
    expect(classify(null)).toBe("not_valid");
    expect(classify(outcome("valid", null))).toBe("unscored");
    expect(classify(outcome("valid", 1, { maxScore: 0 }))).toBe("unscored");
    expect(classify(outcome("valid", 5))).toBe("pass");
  });

  it("freezes the raw verdict when the primary metric hides an in-place rejudgement", () => {
    const latency = [LATENCY];
    const before = [trial("t", outcome("valid", 4, { metrics: { latency: 3 } }))];
    const r1 = buildReport(job(latency), before, "finished", 1, at);
    expect(r1.metric).toBe("latency");
    expect(r1.methods[0]?.entries[0]).toMatchObject({
      value: 3,
      verdict: { execution: "succeeded", score: 4, maxScore: 4, metrics: { latency: 3 } },
    });
    // Same Runs, same latency, score 4/4 → 0/4: the old comparison saw no change.
    const after = [trial("t", outcome("valid", 0, { metrics: { latency: 3 } }))];
    const r2 = buildReport(job(latency), after, "consolidate", 2, at);
    expect(sameResults(r1, r2)).toBe(false);
    expect(entryClass(r1.methods[0]?.entries[0] as never, r1.metric)).toBe("pass");
    expect(entryClass(r2.methods[0]?.entries[0] as never, r2.metric)).toBe("fail");
  });

  it("reads revisions written before verdicts without inventing a class or a new revision", () => {
    const legacy = (metrics: BenchJob["metrics"] = []) => {
      const r = buildReport(job(metrics), four(), "finished", 1, at);
      for (const m of r.methods) for (const e of m.entries) delete e.verdict;
      return r;
    };
    const old = legacy();
    expect(tasks(selectSamples(old, { ...filter, outcome: "pass" }))).toEqual(["full"]);
    expect(tasks(selectSamples(old, { ...filter, outcome: "fail" }))).toEqual(["partial", "zero"]);
    // Only the score scale lets the class follow from the recorded value.
    const other = legacy([LATENCY]);
    const s = selectSamples(other, { ...filter, outcome: "fail" });
    expect(tasks(s)).toEqual([]);
    expect(s.excluded).toEqual({ unverifiable: 3, not_valid: 1 });
    // A current rebuild with verdicts agrees with the old revision: reading appends nothing.
    expect(sameResults(old, buildReport(job(), four(), "backfill", 2, at))).toBe(true);
  });

  it("keeps a review digest instead of the review text in the report", () => {
    const review = {
      files: [],
      items: [{ criterion: "hidden-tests-passed", score: 1 }],
      details: {},
    };
    const r = buildReport(job(), [trial("t", outcome("valid", 4, { review }))], "finished", 1, at);
    expect(r.methods[0]?.entries[0]?.verdict?.review).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(r)).not.toContain("hidden-tests-passed");
  });
});
