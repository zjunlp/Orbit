import { SCORE_METRIC } from "@zjunlp/orbit/metrics";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { buildReport } from "../../orbit/src/bench/summary.ts";
import { useAsync } from "../src/lib/use.ts";
import { conditionDifferences } from "../src/pages/bench/conditions.ts";
import { reportSummary, reviewRows } from "../src/pages/bench/inspection.ts";
import { JobSetup, JobTiming } from "../src/pages/bench/JobEvidence.tsx";
import { TrialBrowser } from "../src/pages/bench/TrialBrowser.tsx";
import { conversationJob } from "./fixtures/conversation.ts";

vi.mock("../src/lib/use.ts", () => ({ useAsync: vi.fn() }));
vi.mock("../src/lib/router.ts", () => ({
  useLocation: () => ({ query: new URLSearchParams("report=1") }),
  setQuery: vi.fn(),
  onLinkClick: vi.fn(),
}));

it("displays a saved revision's adopted attempt, scoring and cleanup without live evidence", () => {
  const { job, trials } = conversationJob();
  const report = buildReport(job, trials, "finished", 1, job.createdAt);
  for (const m of report.methods) {
    for (const e of m.entries) Object.assign(e, { attempt: 3, scoring: 2, cleanup: "missing" });
  }
  const html = renderToStaticMarkup(
    <TrialBrowser
      job={job}
      rows={reviewRows(job, [], report.metric, report)}
      summary={reportSummary(report)}
      metric={SCORE_METRIC}
    />,
  );
  expect(html).toContain("Attempt 3 · Scoring 2");
  expect(html).toContain(">missing</td>");
});

it("shows scheduling hints separately from evaluation conditions", () => {
  const { job } = conversationJob();
  const workload = {
    chain: "dgm",
    batch: "round-1",
    solveMs: 123,
    verifyMs: 456,
    next: { gapMs: 500, workMs: 9000, probability: 0.75 },
  };
  const hinted = { ...job, spec: { ...job.spec, workload } };
  const html = renderToStaticMarkup(<JobSetup job={hinted} />);
  expect(html).toContain("Chain dgm · Batch round-1");
  expect(html).not.toContain("Online estimation");
  expect(html).toContain("Estimated lease per solve 123 ms");
  expect(html).toContain("Estimated lease per verification 456 ms");
  expect(html).toContain("Probability 0.75");
  expect(conditionDifferences([job, hinted])).toEqual([]);
});

it("shows cold-start progress without inventing a solve estimate", () => {
  const { job } = conversationJob();
  const release = "2026-12-13T00:00:00.123Z";
  const workload = {
    chain: "dgm",
    batch: "round-0",
    progress: { rounds: 0, sumMs: 0, releasedAtMs: Date.parse(release) },
    verifyMs: 456,
  };
  const hinted = { ...job, spec: { ...job.spec, workload } };
  const html = renderToStaticMarkup(<JobSetup job={hinted} />);
  expect(html).toContain("Completed rounds 0 · Total improvement time 0 ms");
  expect(html).toContain(`Shared release ${release}`);
  expect(html).not.toContain("Estimated lease per solve");
  expect(html).toContain("Estimated lease per verification 456 ms");
  expect(conditionDifferences([job, hinted])).toEqual([]);
  const setup = (verifyMs?: number) =>
    renderToStaticMarkup(
      <JobSetup
        job={{
          ...hinted,
          spec: { ...hinted.spec, workload: { ...workload, verifyMs, online: { stage: "step" } } },
        }}
      />,
    );
  expect(setup()).toContain("Online estimation · Stage step · No initial estimates supplied");
  expect(setup(456)).toContain("Initial estimates supplied below");
});

it("shows decision-time estimates separately from the observed duration", () => {
  const row = {
    phase: "solve",
    trials: ["t"],
    waitedFor: [],
    seconds: { queue: 1, start: 2, run: 3, cleanup: 4 },
  };
  const forecast = {
    solveMs: 1500,
    solveSamples: 2,
    verifySamples: 0,
    opportunities: 2,
    continuations: 1,
    workSamples: 1,
    next: { probability: 0.5, gapMs: 500, workMs: 9000 },
  };
  const runs = [
    { ...row, runId: "first" },
    { ...row, runId: "second", scheduling: { forecast } },
    {
      ...row,
      runId: "third",
      scheduling: { adaptive: { limit: 4, ceiling: 16, initial: 4, step: 2, windowSec: 120 } },
    },
  ];
  vi.mocked(useAsync).mockReturnValueOnce({
    data: { timeline: { runs }, receivedAt: "2026-12-17T01:00:00Z" },
    loading: false,
    error: null,
    reload: vi.fn(),
  });
  const html = renderToStaticMarkup(<JobTiming id="j" active={false} generation={1} />);
  expect(html.match(/Docker limit at dispatch/g)).toHaveLength(1);
  expect(html).toContain("Docker limit at dispatch 4 · Ceiling 16");
  expect(html.match(/Estimates at dispatch/g)).toHaveLength(1);
  expect(html).toContain("Solve 1500 ms · 2 local samples");
  expect(html).toContain("Verify —");
  expect(html).toContain("Observed continuations 1/2");
  expect(html).toContain("Next batch · Probability 0.5");
  expect(html).toContain("Delay 500 ms · Work 9000 ms");
  expect(html).toContain("Measured batches 1");
});
