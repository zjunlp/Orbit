import { fmtCi, type MetricDef } from "@zjunlp/orbit/metrics";
import { useMemo } from "react";
import { ciTitle, ScoreCell } from "../../components/BenchMetrics.tsx";
import { Link } from "../../components/ui.tsx";
import type { BenchJob, MethodSummary } from "../../lib/api.ts";
import { onLinkClick, useLocation } from "../../lib/router.ts";
import { useHorizontalScroll } from "../../lib/scroll.ts";
import { matrixListHref, type ReviewRow, reviewHref } from "./inspection.ts";
import { TrialCell } from "./TrialCell.tsx";

/** Solve resources a task ran with when the benchmark has a resources file. */
function resourceTitle(r: Record<string, number | undefined> | undefined): string | undefined {
  if (!r) return undefined;
  const parts = Object.entries(r)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${v}`);
  return parts.length ? `solve resources: ${parts.join(", ")}` : undefined;
}

export function JobMatrix({
  job,
  trials,
  summary,
  metric,
  href,
  onViewAll,
}: {
  job: BenchJob;
  trials: ReviewRow[];
  summary: MethodSummary[];
  metric: MetricDef;
  href: (row: ReviewRow) => string;
  onViewAll: () => void;
}) {
  const { query } = useLocation();
  const scroll = useHorizontalScroll<HTMLDivElement>(reviewHref(job.id, query));
  const methods = summary.map((s) => s.method);
  const tasks = useMemo(() => [...new Set(trials.map((t) => t.task))], [trials]);
  const cells = useMemo(() => {
    const m = new Map<string, ReviewRow[]>();
    for (const t of trials) {
      const k = `${t.task}\u0000${t.method}`;
      const group = m.get(k);
      if (group) group.push(t);
      else m.set(k, [t]);
    }
    return m;
  }, [trials]);
  // Limit repeated scores without splitting a task and its configurations across matrix pages.
  const preview = Math.max(1, Math.min(6, Math.floor(500 / cells.size)));
  const truncated = [...cells.values()].some((samples) => samples.length > preview);
  return (
    <section className="card">
      <div className="card-h">
        {metric.label}{" "}
        <span className="sub">
          per trial{metric.description ? ` · ${metric.description}` : ""}
          {truncated ? ` · Showing the first ${preview} per cell` : " · click a cell for the trial"}
        </span>
        <div className="spacer" />
      </div>
      <div {...scroll} style={{ overflowX: "auto" }}>
        <table className="table matrix">
          <thead>
            <tr>
              <th>Task</th>
              {methods.map((m) => (
                <th key={m}>{m}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task}>
                <td className="mono" title={resourceTitle(job.resources?.[task])}>
                  {task}
                </td>
                {methods.map((m) => {
                  const samples = cells.get(`${task}\u0000${m}`) ?? [];
                  return (
                    <td key={m}>
                      <div
                        className="row"
                        style={{ gap: 4, justifyContent: "center", flexWrap: "wrap" }}
                      >
                        {samples.slice(0, preview).map((t) => (
                          <TrialCell
                            key={t.id}
                            row={t}
                            href={href(t)}
                            showSeed={!!t.sampleRef || (job.spec.seeds ?? 1) > 1}
                            metric={metric}
                          />
                        ))}
                        {samples.length > preview && (
                          <Link
                            className="link"
                            href={matrixListHref(job.id, query, task, m)}
                            aria-label={`View all ${samples.length} trials for ${task} · ${m}`}
                            onClick={(event) => {
                              onLinkClick(event);
                              if (event.defaultPrevented) onViewAll();
                            }}
                          >
                            View all {samples.length}
                          </Link>
                        )}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
            <tr className="mean">
              <td>Mean over tasks</td>
              {summary.map((s) => {
                const st = s.metrics[metric.name] ?? null;
                return (
                  <td key={s.method}>
                    <ScoreCell
                      value={st?.mean ?? null}
                      metric={metric}
                      evaluation={st ? "valid" : "unknown"}
                      note={fmtCi(st, metric) || undefined}
                      title={ciTitle(st, metric)}
                    />
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
