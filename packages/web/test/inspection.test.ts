import { expect, test } from "vitest";
import { buildReport } from "../../orbit/src/bench/summary.ts";
import {
  binaryResult,
  evidenceHref,
  filterRows,
  matrixListHref,
  pageSize,
  reportSelection,
  reportSummary,
  resultPage,
  reviewHref,
  reviewRows,
  sampleChoices,
  samplePageSize,
} from "../src/pages/bench/inspection.ts";
import { conversationJob } from "./fixtures/conversation.ts";

function savedTrial() {
  const { job, trials } = conversationJob();
  const trial = trials[0];
  if (!trial?.outcome || !trial.solveRunId) throw new Error("Incomplete fixture");
  const report = buildReport(job, [trial], "finished", 1, job.createdAt);
  return { job, trial, report, outcome: trial.outcome, solve: trial.solveRunId };
}

test("a legacy report never inherits a replay digest from a newer scoring", () => {
  const { job, trial, outcome, report } = savedTrial();
  outcome.environmentDigests = [`sha256:${"a".repeat(64)}`];
  const [row] = reviewRows(job, [trial], report.metric, report);
  expect(row?.trial?.outcome).toBeDefined();
  expect(row?.trial?.outcome?.environmentDigests).toBeUndefined();
});

test("saved evidence resolves a replaced verifier inside a superseded solve", () => {
  const { job, trial, outcome, solve, report } = savedTrial();
  const scoring = { verifyRunId: trial.verifyRunId, endedAt: trial.endedAt, outcome };
  trial.solveRunId = "replacement";
  trial.verifyRunId = "new-verify";
  trial.outcome = { ...outcome, score: 1 };
  trial.verification = { by: "orbit", environment: "separate" };
  trial.priorAttempts = [
    { solveRunId: solve, verifyRunId: "rescore", outcome: trial.outcome, history: [scoring] },
  ];
  const [row] = reviewRows(job, [trial], report.metric, report);
  expect(row?.trial).toMatchObject({ ...scoring, solveRunId: solve, history: [] });
  expect(row?.trial?.verification).toBeUndefined();
  expect(row?.value).toBe(0);
  expect(reviewRows(job, [trial], report.metric)[0]?.value).toBe(100);
  expect(reportSummary(report)[0]).toMatchObject({ trials: 1, valid: 1, invalid: 0, pending: 0 });
});

test("a saved row keeps its scoring when a retry replaces a twice-judged solve", () => {
  const { job, trial, outcome, solve } = savedTrial();
  const source = { jobId: "original", trialId: "original.1" };
  const verification = { by: "runner", environment: "shared" } as const;
  const first = { ...outcome, issues: ["first scoring"], metrics: { latency: 10 } };
  trial.verifyRunId = null;
  trial.outcome = first;
  const report = buildReport(job, [trial], "finished", 1, job.createdAt);
  const endedAt = trial.endedAt;
  trial.priorAttempts = [
    {
      solveRunId: solve,
      verifyRunId: null,
      source,
      verification,
      outcome: { ...first, issues: ["second scoring"] },
      history: [{ verifyRunId: null, endedAt, outcome: first }],
    },
  ];
  trial.source = { jobId: "replacement", trialId: "replacement.1" };
  trial.verification = { by: "orbit", environment: "separate" };
  trial.solveRunId = "replacement";
  trial.endedAt = "2026-11-18T00:00:00Z";
  trial.outcome = outcome;
  const [row] = reviewRows(job, [trial], report.metric, report);
  expect(row?.trial).toMatchObject({
    solveRunId: solve,
    verifyRunId: null,
    verification,
    source,
    endedAt,
    issues: ["first scoring"],
    outcome: first,
  });
  const entry = report.methods[0]?.entries[0];
  if (!entry) throw new Error("Missing entry");
  entry.scoring = 3;
  expect(reviewRows(job, [trial], report.metric, report)[0]?.trial).toBeUndefined();
});

test("saved cleanup and secondary metrics survive later changes to the same Run", () => {
  const { job, trial, report, outcome } = savedTrial();
  const entry = report.methods[0]?.entries[0];
  if (!entry?.verdict) throw new Error("Missing verdict");
  entry.verdict.metrics = { latency: 10 };
  trial.outcome = { ...outcome, metrics: { latency: 20 } };
  for (const cleanup of ["failed", "missing"] as const) {
    entry.cleanup = cleanup;
    const [row] = reviewRows(job, [trial], report.metric, report);
    expect(row?.trial?.outcome).toMatchObject({ cleanup: "failed", metrics: { latency: 10 } });
  }
  expect(trial.outcome).toMatchObject({ cleanup: "done", metrics: { latency: 20 } });
});

test("a pre-launch error stays with its numbered attempt after adoption", () => {
  const { job, trial, outcome } = savedTrial();
  const failure = {
    ...outcome,
    execution: "skipped",
    evaluation: "invalid" as const,
    score: null,
    issues: ["submission rejected"],
    review: null,
  };
  const report = buildReport(
    job,
    [{ ...trial, outcome: failure, solveRunId: null, verifyRunId: null }],
    "finished",
    1,
    job.createdAt,
  );
  trial.priorAttempts = [{ solveRunId: null, verifyRunId: null, outcome: failure, history: [] }];
  const [row] = reviewRows(job, [trial], report.metric, report);
  expect(row?.trial).toMatchObject({
    solveRunId: null,
    verifyRunId: null,
    outcome: failure,
    endedAt: null,
  });
});

test("retained verdict, sample and job mismatches never open a different trial's evidence", () => {
  const { job, trial, outcome, report } = savedTrial();
  for (const mismatch of [
    [],
    [{ ...trial, jobId: "other" }],
    [{ ...trial, seed: 2, sampleRef: undefined }],
    [{ ...trial, outcome: { ...outcome, score: 1 } }],
    [{ ...trial, verifyRunId: "rescore" }],
  ]) {
    const [row] = reviewRows(job, mismatch, report.metric, report);
    expect(row).toMatchObject({ value: 0, evaluation: "valid" });
    expect(row?.trial).toBeUndefined();
    expect(row?.unavailable).toBeTruthy();
  }
});

test("a saved binary score remains filterable even after its evidence is gone", () => {
  const { job, report } = savedTrial();
  const [row] = reviewRows(job, [], report.metric, report);
  if (!row?.unavailable) throw new Error("Expected missing evidence");
  const unsolved = new URLSearchParams("result=unfinished");
  expect(filterRows([row], job, unsolved)).toEqual([row]);
  expect(binaryResult({ ...row, evaluation: "invalid" }, job)).toBeNull();
  // A frozen verdict decides on any primary metric; older revisions only had the score scale.
  const [other] = reviewRows(job, [], "other", { ...report, metric: "other" });
  if (!other) throw new Error("Expected a reported row");
  expect(binaryResult(other, job)).toBe(false);
  expect(binaryResult({ ...row, verdict: undefined, reportedScore: 100 }, job)).toBe(true);
  expect(binaryResult({ ...other, verdict: undefined }, job)).toBeNull();
});

test("an older revision without a verdict never borrows the current trial's score", () => {
  const { job, trial, report } = savedTrial();
  const legacy = {
    ...report,
    metric: "other",
    methods: report.methods.map((m) => ({
      ...m,
      entries: m.entries.map(({ verdict: _verdict, ...e }) => ({ ...e, value: null })),
    })),
  };
  const [row] = reviewRows(job, [trial], "other", legacy);
  if (!row?.trial) throw new Error("Expected the retained trial to be attached");
  expect(binaryResult(row, job)).toBeNull();
  expect(row.trial.outcome?.score).toBeNull();
  // Current rows still classify from the trial itself.
  expect(binaryResult(reviewRows(job, [trial], "other")[0] as never, job)).toBe(false);
});

test("partial, unsolved and invalid are distinct result filters", () => {
  const { job, trial, outcome, report } = savedTrial();
  if (!job.capabilities) throw new Error("Missing benchmark capabilities");
  const unsolved = new URLSearchParams("result=unfinished");
  const rows = reviewRows(job, [trial], report.metric);
  expect(filterRows(rows, job, unsolved)).toHaveLength(1);
  job.capabilities.scoreKind = "scalar";
  trial.outcome = { ...outcome, score: 0.4 };
  const scalar = reviewRows(job, [trial], report.metric);
  expect(filterRows(scalar, job, unsolved)).toHaveLength(0);
  expect(filterRows(scalar, job, new URLSearchParams("result=invalid"))).toHaveLength(0);
  trial.outcome = { ...outcome, evaluation: "invalid", score: null };
  const invalid = reviewRows(job, [trial], report.metric);
  expect(filterRows(invalid, job, new URLSearchParams("result=invalid"))).toHaveLength(1);
});

test("only a single positive safe revision pins the review to a report", () => {
  const select = (search: string) => reportSelection(new URLSearchParams(search));
  expect(select("")).toEqual({ requested: null, invalid: false, revision: null });
  for (const valid of ["1", String(Number.MAX_SAFE_INTEGER)]) {
    expect(select(`report=${valid}`)).toEqual({
      requested: valid,
      invalid: false,
      revision: valid,
    });
  }
  for (const value of ["", "0", "01", "-1", "1e2", "1&report=1", "9007199254740992"]) {
    expect(select(`report=${value}`)).toMatchObject({ invalid: true, revision: null });
  }
});

test("return links never narrow an ambiguous report selection to its first revision", () => {
  const query = new URLSearchParams("report=1&q=task&report=3&tab=artifacts");
  expect(reviewHref("demo", query)).toBe("/bench/demo?report=1&report=3&q=task");
});

test("matrix pagination keeps all method pairs and the back link keeps the review subset", () => {
  const { job, trial, report } = savedTrial();
  const [sample] = reviewRows(job, [trial], report.metric);
  if (!sample) throw new Error("Missing trial");
  const rows = Array.from({ length: pageSize + 1 }, (_, i) =>
    ["left", "right"].map((method) => ({ ...sample, method, task: String(i) })),
  ).flat();
  const q = new URLSearchParams("report=1&q=search&view=matrix&page=3&tab=evidence&file=3");
  const last = resultPage(rows, q);
  expect(last.page).toBe(2);
  expect(last.rows.map((r) => r.method)).toEqual(["left", "right"]);
  expect(reviewHref(job.id, q, undefined, last.page)).toBe(
    "/bench/synthetic-conversations?report=1&q=search&view=matrix&page=2",
  );
  const tab = new URLSearchParams(evidenceHref(q, "?tab=f2"));
  expect(tab.get("tab")).toBe("f2");
  expect(tab.get("report")).toBe("1");
  expect(tab.has("file")).toBe(false);
});

test("a dense matrix cell opens every matching trial in a paginated, pinned list", () => {
  const { job, trial, report } = savedTrial();
  const task = "alpha#1 + β",
    method = "left & right";
  const rows = reviewRows(
    job,
    Array.from({ length: 101 }, (_, i) => ({
      ...trial,
      task,
      method: i < 100 ? method : "other",
      sampleRef: undefined,
      seed: i + 1,
      id: String(i),
    })),
    report.metric,
  );
  const matrix = new URLSearchParams("report=7&q=alpha&view=matrix&page=3&result=all&metric=score");
  const url = new URL(matrixListHref(job.id, matrix, task, method), "http://localhost");
  expect(matrix.get("page")).toBe("3");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    report: "7",
    q: "alpha",
    view: "list",
    result: "all",
    metric: "score",
    task,
    method,
  });
  const matches = filterRows(rows, job, url.searchParams);
  expect(matches).toHaveLength(100);
  expect(resultPage(matches, url.searchParams).pages).toBe(2);
  url.searchParams.set("page", "2");
  expect(resultPage(matches, url.searchParams).rows.at(-1)?.id).toBe("99");
});

test("large sample choices preserve selected identities outside the visible search and page", () => {
  const items = Array.from({ length: 100_000 }, (_, i) => ({
    sampleId: `sha256:${String(i).padStart(64, "0")}`,
    taskId: `Task-${i}`,
    initialStateId: String(i),
    initialStateDigest: `sha256:${"a".repeat(64)}`,
    environmentSeed: 0,
    policySeed: 0 as const,
    benchmarkProfile: "fixture",
    repetition: 0,
  }));
  const last = items.at(-1);
  if (!last) throw new Error("Missing last sample");
  const first = sampleChoices(items, last.sampleId, "", 0);
  expect(first.choices).toHaveLength(samplePageSize + 1);
  expect(first.choices[0]).toBe(last);
  const end = sampleChoices(items, last.sampleId, "", first.pages);
  expect(end.choices).toHaveLength(samplePageSize);
  expect(end.choices.at(-1)).toBe(last);
  expect(sampleChoices(items, "", "TASK-99999", 0).choices).toEqual([last]);
  const missing = sampleChoices(items, last.sampleId, "unknown", 7);
  expect(missing.count).toBe(0);
  expect(missing.choices).toEqual([last]);
});
