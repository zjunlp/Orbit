import { SCORE_METRIC } from "@zjunlp/orbit/metrics";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { buildReport } from "../../orbit/src/bench/summary.ts";
import { reportSummary, reviewRows } from "../src/pages/bench/inspection.ts";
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
