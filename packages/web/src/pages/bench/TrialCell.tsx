import { fmtMetric, type MetricDef } from "@zjunlp/orbit/metrics";
import { sampleLabel } from "@zjunlp/orbit/naming";
import { ScoreCell } from "../../components/BenchMetrics.tsx";
import { Link } from "../../components/ui.tsx";
import { type ReviewRow, reviewRunHref } from "./inspection.ts";

export function RunLinks({ row, query }: { row: ReviewRow; query: URLSearchParams }) {
  if (row.unavailable || !row.trial) return <span className="muted">—</span>;
  return (
    <span className="row inspection-runs">
      {row.solveRunId && <Link href={reviewRunHref(row.solveRunId, query, row.trial)}>Solve</Link>}
      {row.verifyRunId ? (
        <Link href={reviewRunHref(row.verifyRunId, query, row.trial)}>Verify</Link>
      ) : row.trial?.verification &&
        (row.trial.verification.by === "runner" ||
          row.trial.verification.environment === "shared") ? (
        <span className="muted">Verified inside solve</span>
      ) : null}
    </span>
  );
}

export function TrialCell({
  row,
  metric,
  href,
  showSeed,
}: {
  row: ReviewRow;
  metric: MetricDef;
  href: string;
  showSeed: boolean;
}) {
  const outcome = row.trial?.outcome;
  const title = [
    `${row.task} · ${row.method} #${sampleLabel(row)}`,
    `${row.evaluation} · ${fmtMetric(row.value, metric)}`,
    outcome && `Execution ${outcome.execution} · cleanup ${outcome.cleanup}`,
    row.unavailable,
    ...(outcome?.issues ?? []),
  ]
    .filter(Boolean)
    .join("\n");
  return (
    <ScoreCell
      metric={metric}
      value={row.value}
      evaluation={row.evaluation}
      href={href}
      note={showSeed ? `#${sampleLabel(row)}` : undefined}
      title={title}
    />
  );
}
