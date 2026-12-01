import type {
  CurriculumEvidence,
  CurriculumOptions,
  CurriculumView,
} from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { parent } from "../../orbit/test/fixtures/gate.ts";
import {
  CurriculumDetail,
  CurriculumEditor,
  clearSubmittedCurriculumDraft,
  correctionInputs,
  curriculumAdmissionReports,
  curriculumEditorIssues,
  curriculumFinalReports,
  curriculumGateIssues,
  curriculumNextCommand,
  curriculumRoundParents,
  curriculumTrainingReports,
  remainingCurriculumFinals,
  updateCurriculumRound,
} from "../src/pages/Curricula.tsx";

import {
  curriculumEditorFixture,
  curriculumGateFixture,
  curriculumViewFixture as view,
} from "./fixtures/curriculum.ts";

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

function finalEvidence(data: CurriculumView): CurriculumEvidence {
  const final = data.plan.input.finals[0];
  if (!final) throw new Error("fixture final missing");
  return {
    id: "final-evidence",
    curriculum: data.plan.id,
    createdAt: data.plan.createdAt,
    input: {
      kind: "final",
      order: "ab",
      replicate: 1,
      dataset: final.id,
      report: final.baseline,
      extraJobs: [],
      extraRuns: [],
    },
    parent: parent.revision,
    endpoint: parent.revision,
    accepted: 0,
    tokens: 120,
    complete: true,
    pendingJobs: [],
    unknownRuns: [],
    jobs: [],
    reports: [],
    gates: [],
    runs: [],
  };
}

it("shows authoritative cumulative final budget excess without promising an unchanged correction will unblock it", () => {
  const data = view();
  const row = { ...finalEvidence(data), complete: false, tokens: 1440 };
  data.evidence = [row];
  const chain = data.next[0];
  if (!chain) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.stage = null;
  chain.tokens = 99999;
  chain.budgetBlockers = [
    {
      kind: "final",
      stage: null,
      stageId: null,
      evidence: [row.id],
      charged: 1440,
      limit: 1000,
      excess: 440,
    },
  ];
  const html = renderToStaticMarkup(
    <CurriculumDetail view={data} reload={() => {}} onNewComparison={() => {}} />,
  );
  expect(html).toContain("Budget exceeded");
  expect(html).toContain("Final reserve · all final datasets");
  expect(html).toContain("1,440 tokens");
  expect(html).toContain("1,000 tokens");
  expect(html).toContain("440 tokens");
  expect(html).toContain("New comparison</button>");
  expect(html).toContain("Update accounting evidence");
  expect(html).toContain("Submitting unchanged evidence will leave the budget exceeded");
  expect(html).not.toContain("Complete the missing evidence");
  expect(html).not.toContain("0 Runs have unknown usage");
  expect(html).not.toContain("99,999 tokens");
  expect(row.complete).toBe(false);
});

it("labels a stage's own frozen budget using the daemon projection instead of the next stage's limit", () => {
  const data = view();
  const chain = data.next[0];
  if (!chain) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.stage = 1;
  chain.tokens = 10000;
  chain.budgetBlockers = [
    {
      kind: "stage",
      stage: 0,
      stageId: "a",
      evidence: ["stage-evidence"],
      charged: 840,
      limit: 800,
      excess: 40,
    },
  ];
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Stage 1 · a");
  expect(html).toContain("840 tokens");
  expect(html).toContain("800 tokens");
  expect(html).toContain("40 tokens");
  expect(html).not.toContain("Wait for the remaining practice stages");
});

it("keeps unknown costs and invalid final coverage visible alongside an already exceeded budget", () => {
  const data = view();
  const row = {
    ...finalEvidence(data),
    complete: false,
    tokens: 1440,
    unknownRuns: ["unknown"],
    pendingJobs: ["pending"],
  };
  data.evidence = [row];
  const chain = data.next[0],
    cell = data.comparison[0];
  if (!chain || !cell?.baseline) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.budgetBlockers = [
    {
      kind: "final",
      stage: null,
      stageId: null,
      evidence: [row.id],
      charged: 1440,
      limit: 1000,
      excess: 440,
    },
  ];
  cell.status = "incomplete";
  cell.evidence = row.id;
  cell.result = { ...cell.baseline, tasks: 3 };
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Budget exceeded");
  expect(html).toContain("Known charges");
  expect(html).toContain("At least over");
  expect(html).toContain("total usage is not yet established");
  expect(html).toContain("1 Runs have unknown usage; 1");
  expect(html).toContain("Final evaluation coverage is incomplete");
  expect(html).toContain("Correct final evaluation");
  expect(html).not.toContain("Complete the missing evidence");
});

it("offers final evaluation repair separately from complete cost accounting", () => {
  const data = view();
  const row = finalEvidence(data);
  data.evidence = [row];
  const chain = data.next[0],
    cell = data.comparison[0];
  if (!chain || !cell?.baseline) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.stage = null;
  cell.status = "incomplete";
  cell.evidence = row.id;
  cell.result = { ...cell.baseline, tasks: 3 };
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Correct final evaluation");
  expect(html).toContain("Cost accounting is complete");
  expect(html).toContain("Complete the final evaluations");
  expect(html).not.toContain("Waiting for other orders");
  expect(row.complete).toBe(true);
  cell.baseline = { ...cell.baseline, tasks: 3 };
  const historical = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(historical).toContain("Start a new comparison");
  expect(historical).toContain("frozen final baseline lacks valid evaluations");
  expect(historical).not.toContain("Correct final evaluation");
});

it("offers remaining final datasets and filters reports by canonical benchmark, task hash and endpoint", () => {
  const data = view();
  const final = data.plan.finals[0],
    input = data.plan.input.finals[0],
    chain = data.next[0],
    cell = data.comparison[0];
  if (!final || !input || !chain || !cell) throw new Error("fixture final missing");
  data.plan.finals.push({ ...final, id: "second" });
  data.plan.input.finals.push({ ...input, id: "second" });
  data.evidence = [finalEvidence(data)];
  expect(remainingCurriculumFinals(data, chain).map((row) => row.id)).toEqual(["second"]);
  const report: CurriculumOptions["reports"][number] = {
    ref: input.baseline,
    benchmark: cell.benchmark,
    registration: "alias",
    name: "Endpoint final",
    metric: "score",
    revision: chain.parent.revision,
    tasks: 4,
    validTasks: 3,
    taskFile: final.evidence.job.taskFile?.sha256 ?? null,
    partition: "final",
    createdAt: data.plan.createdAt,
  };
  const options = {
    policies: [],
    reports: [
      report,
      { ...report, benchmark: "other" },
      { ...report, taskFile: "different" },
      { ...report, revision: "different" },
      { ...report, metric: "accuracy" },
    ],
  };
  expect(curriculumFinalReports(data, chain, options, final.id)).toEqual([report]);
  expect(curriculumFinalReports(data, chain, options, "unknown")).toEqual([]);
});

it("uses default, policy and per-dataset admission metrics without collapsing ambiguous matches", () => {
  const context = evidenceContext();
  const gate = context.policy.gate;
  const score = { ...context.training, partition: "gate" as const, taskFile: gate.tasks.sha256 };
  const accuracy = { ...score, metric: "accuracy", ref: { ...score.ref, job: "accuracy" } };
  const duplicate = { ...accuracy, ref: { ...accuracy.ref, job: "second-accuracy" } };
  const reports = [
    score,
    accuracy,
    duplicate,
    { ...accuracy, partition: "evolve" as const },
    { ...accuracy, benchmark: "other" },
    { ...accuracy, taskFile: "other" },
  ];
  expect(curriculumAdmissionReports(reports, gate)).toEqual([score]);
  expect(curriculumAdmissionReports(reports, gate, "accuracy")).toEqual([accuracy, duplicate]);
  expect(curriculumAdmissionReports(reports, { ...gate, metric: "score" }, "accuracy")).toEqual([
    score,
  ]);
  expect(curriculumAdmissionReports(reports, { ...gate, metric: "missing" })).toEqual([]);
});

it("matches evolve evidence to the frozen metric and task file for each continuing parent", () => {
  const data = view();
  const chain = data.next[0];
  if (!chain?.template?.job.taskFile) throw new Error("fixture template missing");
  chain.template.report.metric = "accuracy";
  const current = {
    ...evidenceContext().training,
    revision: "next-parent",
    taskFile: chain.template.job.taskFile.sha256,
    metric: "accuracy",
  };
  const options = {
    policies: [],
    reports: [
      current,
      { ...current, metric: "score" },
      { ...current, taskFile: "other" },
      { ...current, benchmark: "other" },
      { ...current, revision: "previous-parent" },
      { ...current, partition: "gate" as const },
    ],
  };
  expect(curriculumTrainingReports(chain, options, "next-parent")).toEqual([current]);
  expect(curriculumTrainingReports(chain, options, null)).toEqual([]);
  expect(curriculumTrainingReports({ ...chain, template: null }, options, "next-parent")).toEqual(
    [],
  );
});

it("keeps unexecuted stages and final cells explicitly unmeasured", () => {
  const html = renderToStaticMarkup(<CurriculumDetail view={view()} reload={() => {}} />);
  expect(html).toContain("Ready for next stage");
  expect(html).toContain("Not run");
  expect(html).toContain("not run");
  expect(html).toContain("orbit bench curriculum next plan --json");
  expect(html).not.toContain("Evidence recorded");
  expect(html).toContain("observational");
});

it("offers correction for incomplete usage without silently marking RSI complete", () => {
  const data = view();
  const chain = data.next[0];
  if (!chain) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.reasons = ["One editor has unknown usage."];
  data.evidence.push({
    id: "evidence",
    curriculum: "plan",
    createdAt: "2026-11-20T01:00:00Z",
    input: {
      kind: "stage",
      order: "ab",
      replicate: 1,
      stage: 0,
      rounds: [],
      extraJobs: [],
      extraRuns: ["unknown-run"],
      stop: "editor-failed",
    },
    parent: parent.revision,
    endpoint: parent.revision,
    accepted: 0,
    tokens: 0,
    unknownRuns: ["unknown-run"],
    pendingJobs: [],
    complete: false,
    jobs: [],
    reports: [],
    gates: [],
    runs: [],
  });
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Needs attention");
  expect(html).toContain("Correct incomplete evidence");
  expect(html).toContain("1 Runs have unknown usage");
  expect(html).not.toContain("Evidence recorded");
});

it("excludes archived warm evidence from completed progress and does not offer a futile correction", () => {
  const data = view();
  const chain = data.next[0];
  if (!chain) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.reasons = ["Recorded warm usage has unknown total costs. Create a new comparison."];
  const run = curriculumEditorFixture();
  run.spec.warm = { initialStepTimeoutMin: 10, idleTimeoutMin: 10, maxSteps: 64 };
  data.evidence.push({
    id: "historical-warm-evidence",
    curriculum: "plan",
    createdAt: "2026-11-20T01:00:00Z",
    input: {
      kind: "stage",
      order: "ab",
      replicate: 1,
      stage: 0,
      rounds: [],
      extraJobs: [],
      extraRuns: [run.id],
      stop: "no-change",
    },
    parent: parent.revision,
    endpoint: parent.revision,
    accepted: 0,
    tokens: 123456,
    unknownRuns: [],
    pendingJobs: [],
    complete: true,
    jobs: [],
    reports: [],
    gates: [],
    runs: [run],
  });
  const row = data.evidence[0];
  if (!row) throw new Error("fixture evidence missing");
  for (const complete of [true, false]) {
    row.complete = complete;
    const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
    expect(html).toContain('value="0"');
    expect(html).toContain("0 / 2 practice stages complete");
    expect(html).toContain("Needs review");
    expect(html).toContain("total usage unknown");
    expect(html).toContain("Start a new comparison");
    expect(html).toContain("Recorded warm usage has unknown total costs");
    expect(html).not.toContain('class="completed"');
    expect(html).not.toContain((123456).toLocaleString());
    expect(html).not.toContain("Waiting for other orders");
    expect(html).not.toContain("Correct incomplete evidence");
    expect(row.complete).toBe(complete);
    expect(row.tokens).toBe(123456);
  }
});

it("uses canonical benchmark identity when repairing a stage registered under an alias", () => {
  const data = view();
  const stage = data.plan.input.stages[0];
  const snapshot = data.plan.stages[0];
  const chain = data.next[0];
  if (!stage || !snapshot || !chain) throw new Error("fixture stage missing");
  stage.policy.gate.benchmark = "canonical-benchmark";
  snapshot.evidence.job.spec.benchmark = "friendly-alias";
  const correction = correctionInputs(data.plan, chain, {
    input: {
      kind: "stage",
      order: "ab",
      replicate: 1,
      stage: 0,
      rounds: [],
      extraJobs: [],
      extraRuns: [],
      stop: "editor-failed",
    },
  });
  expect(correction.benchmark).toBe("canonical-benchmark");
  expect(correction.template?.job.spec.benchmark).toBe("friendly-alias");
  expect(correction.policy).toEqual(stage.policy);
});

it("scopes the copyable host command to the chosen order and replicate", () => {
  expect(curriculumNextCommand("plan", { order: "b-then-a", replicate: 3 })).toBe(
    "orbit bench curriculum next plan --order b-then-a --replicate 3 --json",
  );
  const html = renderToStaticMarkup(<CurriculumDetail view={view()} reload={() => {}} />);
  expect(html).toContain("orbit bench curriculum next plan --order ab --replicate 1 --json");
  expect(html).toContain("Copy command");
  expect(html).toContain("Frozen source reports");
  expect(html).toMatch(/href="\/bench\/[^"]+\?report=1"/);
  expect(html).toContain("starts no Runs");
  expect(html).not.toContain('href="/bench/new');
});

it("distinguishes waiting on other orders from incomplete chain evidence", () => {
  const data = view();
  const chain = data.next[0];
  if (!chain) throw new Error("fixture chain missing");
  chain.status = "blocked";
  chain.stage = null;
  chain.reasons = ["Wait until every order has closed its training stages."];
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Waiting for other orders");
  expect(html).toContain("before any final evaluation starts");
  expect(html).not.toContain("Needs attention");
  expect(html).not.toContain("Evaluate the accepted endpoint");
});

it("marks provisional scores and shared baselines without displaying an incomplete delta", () => {
  const data = view();
  const cell = data.comparison[0];
  if (!cell) throw new Error("fixture final missing");
  const stat = { tasks: 4, trials: 4, se: 1, mean: 123.45, ci: [1, 2] as [number, number] };
  data.comparison = [
    { ...cell, status: "incomplete", result: { ...stat, mean: 50 }, diff: stat },
    { ...cell, order: "ba", status: "unchanged" },
  ];
  const html = renderToStaticMarkup(<CurriculumDetail view={data} reload={() => {}} />);
  expect(html).toContain("Incomplete evidence");
  expect(html).toContain("Provisional");
  expect(html).toContain("Baseline reused");
  expect(html).toContain("Shared baseline");
  expect(html).not.toContain("123.45");
});

it("offers numbered setup navigation and an explicit reservation summary before freezing", () => {
  const html = renderToStaticMarkup(
    <CurriculumEditor options={{ reports: [], policies: [] }} onSaved={() => {}} />,
  );
  expect(html).toContain('aria-label="Comparison setup"');
  expect(html).toContain('href="#curriculum-practice"');
  expect(html).toContain("Maximum reserved tokens");
  expect(html).toContain((1200000).toLocaleString());
  expect(html).toContain("Editor usage belongs within the stage budget");
  expect(html).toContain("daemon validates the full policy");
});

it("does not erase a newer comparison draft when an earlier freeze finishes", () => {
  const prefix = "orbit.curriculum-draft.v1:";
  const submitted = { name: "Earlier comparison", model: "fixture-editor" };
  const values = new Map(
    Object.entries(submitted).map(([key, value]) => [prefix + key, JSON.stringify(value)]),
  );
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  values.set(`${prefix}name`, JSON.stringify("Newer comparison"));
  expect(clearSubmittedCurriculumDraft(submitted, storage)).toBe(false);
  expect(values.get(`${prefix}model`)).toBe(JSON.stringify("fixture-editor"));
  values.set(`${prefix}name`, JSON.stringify(submitted.name));
  expect(clearSubmittedCurriculumDraft(submitted, storage)).toBe(true);
  expect(values.size).toBe(0);
});

function evidenceContext() {
  const data = view();
  const stage = data.plan.input.stages[0];
  if (!stage) throw new Error("fixture stage missing");
  return {
    parent: parent.revision,
    benchmark: "fixture",
    policy: stage.policy,
    editor: data.plan.input.editor,
    training: {
      ref: stage.template,
      benchmark: "fixture",
      registration: "friendly-alias",
      name: "Old evolve report",
      metric: "score",
      revision: parent.revision,
      tasks: 4,
      validTasks: 4,
      taskFile: "a".repeat(64),
      partition: "evolve" as const,
      createdAt: data.plan.createdAt,
    },
    trainingJobs: [stage.template.job],
  };
}

it("checks retrieved editor metadata against the parent, frozen editor and declared evolve job", () => {
  const context = evidenceContext();
  const run = curriculumEditorFixture();
  expect(curriculumEditorIssues(run, context)).toEqual([]);
  expect(
    curriculumEditorIssues(
      {
        ...run,
        spec: {
          ...run.spec,
          warm: { initialStepTimeoutMin: 10, idleTimeoutMin: 10, maxSteps: 64 },
        },
      },
      context,
    ),
  ).toContain("A reusable development environment cannot serve as the formal isolated editor.");
  expect(curriculumEditorIssues({ ...run, cleanup: "pending" }, context)).toContain(
    "The editor must have succeeded with cleanup confirmed.",
  );
  expect(
    curriculumEditorIssues(
      curriculumEditorFixture("wrong", {
        "evolve-parent": "different",
        "editor-model": "different",
        "evolve-job": "undeclared",
      }),
      context,
    ),
  ).toEqual(
    expect.arrayContaining([
      "The editor uses a different parent revision.",
      "The editor model or effort differs from the frozen plan.",
      "The editor names a different evolve job.",
    ]),
  );
  expect(
    curriculumEditorIssues(run, {
      ...context,
      training: { ...context.training, revision: "different" },
    }),
  ).toContain("The evolve report does not match this benchmark and parent revision.");
});

it("uses canonical gate identity and follows only accepted compatible parent continuations", () => {
  const context = evidenceContext();
  const gate = curriculumGateFixture();
  gate.verdict.decision = "accept";
  expect(curriculumGateIssues(gate, context)).toEqual([]);
  const rounds = [
    { key: "1", training: "first", editorRun: "editor", gate: gate.id },
    { key: "2", training: "second", editorRun: "next", gate: "" },
  ];
  expect(curriculumRoundParents(rounds, parent.revision, [gate], context)).toEqual([
    parent.revision,
    gate.verdict.inputs.child,
  ]);
  gate.verdict.decision = "reject";
  expect(curriculumRoundParents(rounds, parent.revision, [gate], context)).toEqual([
    parent.revision,
    parent.revision,
  ]);
  gate.verdict.decision = "insufficient";
  expect(curriculumRoundParents(rounds, parent.revision, [gate], context)).toEqual([
    parent.revision,
    parent.revision,
  ]);
  gate.policy.gate.benchmark = "friendly-alias";
  expect(curriculumRoundParents(rounds, parent.revision, [gate], context)).toEqual([
    parent.revision,
    null,
  ]);
});

it("clears dependent selections when a changed round changes the next parent", () => {
  const context = evidenceContext();
  const accepted = curriculumGateFixture("accepted");
  accepted.verdict.decision = "accept";
  const rejected = structuredClone(accepted);
  rejected.id = "rejected";
  rejected.verdict.decision = "reject";
  const rounds = [
    { key: "1", training: "first", editorRun: "editor", gate: accepted.id },
    { key: "2", training: "second", editorRun: "next", gate: "next-gate" },
  ];
  const changed = updateCurriculumRound(
    rounds,
    0,
    "gate",
    rejected.id,
    parent.revision,
    [accepted, rejected],
    context,
  );
  expect(changed[1]).toEqual({ key: "2", training: "", editorRun: "", gate: "" });
  const retrained = updateCurriculumRound(
    rounds,
    0,
    "training",
    "different-report",
    parent.revision,
    [accepted],
    context,
  );
  expect(retrained[0]).toEqual({ key: "1", training: "different-report", editorRun: "", gate: "" });
  expect(retrained[1]).toEqual({ key: "2", training: "", editorRun: "", gate: "" });
});
