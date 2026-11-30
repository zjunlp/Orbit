import type { CurriculumView } from "@zjunlp/orbit/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { fixture, parent } from "../../orbit/test/fixtures/gate.ts";
import { CurriculumDetail, correctionInputs } from "../src/pages/Curricula.tsx";

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

function view(): CurriculumView {
  const f = fixture(4);
  const snapshot = { job: f.target.a, report: f.target.ra, method: "candidate" };
  const ref = { job: f.target.a.id, revision: 1, method: "candidate" };
  const stage = {
    id: "a",
    template: ref,
    admission: [ref],
    policy: f.policy,
    rounds: 1,
    tokens: 10000,
  };
  return {
    plan: {
      id: "plan",
      createdAt: "2026-11-20T00:00:00Z",
      digest: "fixture",
      initial: parent,
      input: {
        name: "Order comparison",
        initial: ref,
        stages: [stage, { ...stage, id: "b" }],
        orders: [
          { id: "ab", stages: ["a", "b"] },
          { id: "ba", stages: ["b", "a"] },
        ],
        replicates: 1,
        finals: [{ id: "final", baseline: ref }],
        finalTokens: 10000,
        editor: { model: "fixture", effort: "medium", tokens: 1000 },
      },
      stages: ["a", "b"].map((id) => ({
        id,
        evidence: snapshot,
        admission: [{ set: "gate", evidence: snapshot }],
      })),
      finals: [{ id: "final", evidence: snapshot }],
    },
    evidence: [],
    superseded: [],
    next: [
      {
        order: "ab",
        replicate: 1,
        status: "stage",
        parent,
        stage: 0,
        benchmark: "fixture",
        template: snapshot,
        policy: f.policy,
        rounds: 1,
        tokens: 10000,
        reasons: [],
        instructions: ["Continue from the accepted parent."],
      },
    ],
    comparison: [
      {
        order: "ab",
        replicate: 1,
        dataset: "final",
        benchmark: "fixture",
        metric: "score",
        endpoint: parent.revision,
        status: "not_run",
        baseline: null,
        result: null,
        diff: null,
        pairedTasks: 0,
        plannedTasks: 4,
        evidence: null,
      },
    ],
    notes: ["This is an observational comparison, not a causal order effect."],
  };
}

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
