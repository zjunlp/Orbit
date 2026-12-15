import { expect, test } from "vitest";
import { buildReport } from "../../orbit/src/bench/summary.ts";
import {
  binaryResult,
  evidenceHref,
  filterRows,
  pageSize,
  reportSummary,
  resultPage,
  reviewHref,
  reviewRows,
} from "../src/pages/bench/inspection.ts";
import { conversationJob } from "./fixtures/conversation.ts";

function savedTrial() {
  const { job, trials } = conversationJob();
  const trial = trials[0];
  if (!trial?.outcome || !trial.solveRunId) throw new Error("Incomplete fixture");
  const report = buildReport(job, [trial], "finished", 1, job.createdAt);
  return { job, trial, report, outcome: trial.outcome, solve: trial.solveRunId };
}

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
