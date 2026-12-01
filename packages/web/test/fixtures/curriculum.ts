// Explicit synthetic model evidence for Web rendering and interaction checks.
import type { CurriculumView } from "@zjunlp/orbit/contracts";
import { fixture, parent } from "../../../orbit/test/fixtures/gate.ts";

export function curriculumViewFixture(): CurriculumView {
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
