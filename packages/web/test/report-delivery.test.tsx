import { SCORE_METRIC } from "@zjunlp/orbit/metrics";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { buildReport } from "../../orbit/src/bench/summary.ts";
import { conditionDifferences } from "../src/pages/bench/conditions.ts";
import { reportSummary, reviewRows } from "../src/pages/bench/inspection.ts";
import { JobSetup } from "../src/pages/bench/JobEvidence.tsx";
import { TrialBrowser } from "../src/pages/bench/TrialBrowser.tsx";
import { conversationJob } from "./fixtures/conversation.ts";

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
  expect(html).toContain("Probability 0.75");
  expect(conditionDifferences([job, hinted])).toEqual([]);
});
