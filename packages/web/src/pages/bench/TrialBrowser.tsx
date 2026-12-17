import type { ReportEntry } from "@zjunlp/orbit/contracts";
import { fmtMetric, type MetricDef } from "@zjunlp/orbit/metrics";
import { sampleLabel } from "@zjunlp/orbit/naming";
import { useRef } from "react";
import {
  IconAlert,
  IconCheck,
  IconCircle,
  IconClock,
  IconSearch,
} from "../../components/icons.tsx";
import { Link } from "../../components/ui.tsx";
import type { BenchJob, MethodSummary } from "../../lib/api.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import {
  binaryResult,
  filterRows,
  hasIssue,
  type ReviewRow,
  resultPage,
  reviewHref,
} from "./inspection.ts";
import { JobMatrix } from "./JobMatrix.tsx";
import { RunLinks } from "./TrialCell.tsx";

type TrialRow = ReviewRow & Pick<ReportEntry, "attempt" | "scoring" | "cleanup">;

function Outcome({ row, job }: { row: ReviewRow; job: BenchJob }) {
  const passed = binaryResult(row, job);
  if (row.evaluation === "invalid")
    return (
      <span className="inspection-alert">
        <IconAlert size={14} />
        Invalid
      </span>
    );
  if (row.evaluation === "unknown")
    return (
      <span className="warn-text">
        <IconAlert size={14} />
        Unknown
      </span>
    );
  if (row.evaluation === "pending")
    return (
      <span className="muted">
        <IconClock size={14} />
        {row.trial?.state ?? "pending"}
      </span>
    );
  if (passed === false)
    return (
      <span>
        <IconCircle size={14} />
        Unsolved
      </span>
    );
  return (
    <span>
      <IconCheck size={14} />
      {passed ? "Passed" : "Valid"}
    </span>
  );
}
export function TrialBrowser({
  job,
  rows,
  summary,
  metric,
}: {
  job: BenchJob;
  rows: ReviewRow[];
  summary: MethodSummary[];
  metric: MetricDef;
}) {
  const { query } = useLocation();
  const matrix = query.get("view") === "matrix",
    method = query.get("method") ?? "",
    seed = query.get("seed") ?? "",
    task = query.get("task");
  const activeFilters =
    task || seed || method || query.get("q") || (query.get("result") ?? "all") !== "all";
  const shown = filterRows(rows, job, query);
  const page = resultPage(shown, query);
  const selection = new Set(shown.map((r) => r.task));
  const q = new URLSearchParams({ from: job.id });
  const subset =
    selection.size > 0 &&
    !job.spec.samplePlan &&
    selection.size < new Set(rows.map((r) => r.task)).size;
  if (subset) for (const id of selection) q.append("task", id);
  const ref = useRef<HTMLElement>(null);
  const patch = (changes: Record<string, string | null>) => setQuery({ page: null, ...changes });
  const reset = () => patch({ q: null, method: null, seed: null, task: null, result: null });
  const jump = (n: number) => {
    setQuery({ page: n === 1 ? null : String(n) });
    ref.current?.scrollIntoView({ block: "start" });
  };
  const href = (row: ReviewRow) => reviewHref(job.id, query, row, page.page);
  const manySamples = !!job.spec.samplePlan || (job.spec.seeds ?? 1) > 1;
  return (
    <section ref={ref} className="inspection-browser">
      <div className="inspection-browser-toolbar">
        <div className="inspection-caption">
          Trials{" "}
          <span className="num" role="status">
            {shown.length === rows.length ? rows.length : `${shown.length} / ${rows.length}`}
          </span>
        </div>
        <div className="inspection-controls">
          <div className="search">
            <IconSearch size={15} />
            <input
              type="search"
              className="input"
              aria-label="Search tasks"
              placeholder="Search tasks"
              value={query.get("q") ?? ""}
              onChange={(e) => patch({ q: e.target.value, task: null })}
            />
          </div>
          <select
            className="input"
            aria-label="Result"
            value={query.get("result") ?? "all"}
            onChange={(e) => patch({ result: e.target.value })}
          >
            <option value="all">All results</option>
            <option value="invalid">
              Invalid ({rows.filter((r) => r.evaluation === "invalid").length})
            </option>
            <option value="issues">Evaluation issues ({rows.filter(hasIssue).length})</option>
            {job.capabilities?.scoreKind === "binary" && (
              <option value="unfinished">
                Unsolved ({rows.filter((r) => binaryResult(r, job) === false).length})
              </option>
            )}
            <option value="active">Pending or in progress</option>
          </select>
          {(summary.length > 1 || method) && (
            <select
              className="input"
              aria-label="Configuration"
              value={method}
              onChange={(e) => patch({ method: e.target.value })}
            >
              <option value="">All configurations</option>
              {summary.map((m) => (
                <option key={m.method} value={m.method}>
                  {m.method}
                </option>
              ))}
            </select>
          )}
          {manySamples && (
            <select
              className="input"
              aria-label={job.spec.samplePlan ? "Initial state" : "Seed"}
              value={seed}
              onChange={(e) => patch({ seed: e.target.value })}
            >
              <option value="">{job.spec.samplePlan ? "All samples" : "All seeds"}</option>
              {job.spec.samplePlan
                ? job.spec.samplePlan.items.map((s) => (
                    <option key={s.sampleId} value={s.sampleId}>
                      {s.taskId} · init {s.initialStateId} · repeat {s.repetition}
                    </option>
                  ))
                : Array.from({ length: job.spec.seeds ?? 1 }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>
                      Seed {n}
                    </option>
                  ))}
            </select>
          )}
        </div>
        <div className="seg">
          {["List", "Matrix"].map((label) => (
            <button
              type="button"
              key={label}
              aria-pressed={matrix === (label === "Matrix")}
              className={matrix === (label === "Matrix") ? "on" : ""}
              onClick={() => patch({ view: label.toLowerCase() })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {activeFilters && (
        <div className="inspection-controls">
          {task && (
            <button type="button" className="btn sm" onClick={() => patch({ task: null })}>
              Clear task: {task}
            </button>
          )}
          {subset && (
            <Link
              className="btn sm"
              href={`/bench/new?${q}`}
              title="Reuse the job setup with the matching tasks across all configurations and seeds"
            >
              Reuse {selection.size} {selection.size === 1 ? "task" : "tasks"}
            </Link>
          )}
          <button type="button" className="btn sm ghost" onClick={reset}>
            Clear filters
          </button>
        </div>
      )}

      {!shown.length ? (
        <div className="inspection-actions">
          <span className="muted">No trials match these filters.</span>
        </div>
      ) : matrix ? (
        <>
          <JobMatrix job={job} summary={summary} metric={metric} trials={page.rows} href={href} />
          <small>Cells reflect the filters. The mean row covers all trials in this version.</small>
        </>
      ) : (
        <div className="inspection-grid">
          <table className="table inspection-list num">
            <thead>
              <tr>
                <th>Task</th>
                <th>Outcome</th>
                <th>Execution</th>
                <th>Cleanup</th>
                <th>Runs</th>
                <th className="r">{metric.label}</th>
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row: TrialRow) => {
                const t = row.trial;
                const o = t?.outcome;
                const live = query.has("report") ? undefined : t;
                const attempt =
                  row.attempt ?? (live ? (live.priorAttempts?.length ?? 0) + 1 : undefined);
                const scoring =
                  row.scoring ?? (live?.outcome ? live.history.length + 1 : undefined);
                const cleanup = row.cleanup ?? o?.cleanup;
                const reason = row.unavailable ?? (o?.issues.join(" · ") || row.failure);
                return (
                  <tr key={row.id}>
                    <td className="wrap">
                      <Link href={href(row)}>{row.task}</Link>
                      {(summary.length > 1 || manySamples) && (
                        <small>
                          {row.method}
                          {manySamples && ` · ${sampleLabel(row)}`}
                        </small>
                      )}
                      {reason && <small title={reason}>{reason}</small>}
                      {!!t?.history.length && t.state !== "done" && (
                        <small>Rechecking saved output</small>
                      )}
                    </td>
                    <td className="inspection-outcome">
                      <Outcome row={row} job={job} />
                    </td>
                    <td className={o?.execution === "succeeded" ? "faint" : undefined}>
                      {o?.execution ?? t?.state ?? "—"}
                    </td>
                    <td
                      className={
                        cleanup === "failed" || cleanup === "missing"
                          ? "inspection-alert"
                          : cleanup === "done"
                            ? "faint"
                            : undefined
                      }
                    >
                      {cleanup ?? "—"}
                    </td>
                    <td>
                      <RunLinks row={row} query={query} />
                      {attempt && (attempt > 1 || (scoring ?? 1) > 1) && (
                        <small>
                          Attempt {attempt}
                          {scoring && ` · Scoring ${scoring}`}
                        </small>
                      )}
                    </td>
                    <td className="r">
                      {row.evaluation === "valid" ? fmtMetric(row.value, metric) : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {page.pages > 1 && (
        <div className="inspection-actions">
          <span className="muted">
            {page.start + 1}–{page.end} of {page.count} {matrix ? "tasks" : "trials"}
          </span>
          <div className="spacer" />
          <button
            type="button"
            className="btn sm"
            onClick={() => jump(page.page - 1)}
            disabled={page.page <= 1}
          >
            Previous
          </button>
          <button
            type="button"
            className="btn sm"
            onClick={() => jump(page.page + 1)}
            disabled={page.page >= page.pages}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}
