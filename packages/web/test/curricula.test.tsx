import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { parent } from "../../orbit/test/fixtures/gate.ts";
import {
  CurriculumDetail,
  CurriculumEditor,
  clearSubmittedCurriculumDraft,
  correctionInputs,
  curriculumNextCommand,
} from "../src/pages/Curricula.tsx";

import { curriculumViewFixture as view } from "./fixtures/curriculum.ts";

vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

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
