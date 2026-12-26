import type { ReportEntry, SamplePlan } from "@zjunlp/orbit/contracts";
import { fmtMetric, type MetricDef } from "@zjunlp/orbit/metrics";
import { sampleLabel } from "@zjunlp/orbit/naming";
import { useMemo, useState } from "react";
import {
  IconAlert,
  IconCheck,
  IconCircle,
  IconClock,
  IconSearch,
} from "../../components/icons.tsx";
import { Link } from "../../components/ui.tsx";
import type { BenchJob, MethodSummary } from "../../lib/api.ts";
import { isActive } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { useRun } from "../../lib/runs-store.ts";
import {
  binaryResult,
  filterResults,
  filterSamples,
  hasIssue,
  type ReviewRow,
  resultPage,
  reviewHref,
  sampleChoices,
  samplePageSize,
} from "./inspection.ts";
import { JobMatrix } from "./JobMatrix.tsx";
import { taskSubsetHref } from "./new-job.ts";
import { RunLinks } from "./TrialCell.tsx";

type TrialRow = ReviewRow & Pick<ReportEntry, "attempt" | "scoring" | "cleanup">;

/** Subscribe only to the visible, unfinished phase. The Trial outcome remains authoritative. */
function PendingRun({ id, phase }: { id: string; phase: "Solve" | "Verify" }) {
  const run = useRun(id);
  const stopping = run && isActive(run.state) && run.stopRequested === "cancel";
  return (
    <>
      <td className="inspection-outcome">
        <span className="muted">
          <IconClock size={14} />
          {stopping ? "Cancel requested" : phase === "Solve" ? "solving" : "verifying"}
        </span>
        {run && (
          <small className="inspection-mobile-phase">
            {phase} · {run.state} · cleanup {run.cleanup}
          </small>
        )}
      </td>
      <td>{run ? `${phase} · ${run.state}` : "—"}</td>
      <td className={run?.cleanup === "failed" ? "inspection-alert" : undefined}>
        {run ? `${phase} · ${run.cleanup}` : "—"}
      </td>
    </>
  );
}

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
export function showTrials(changes: Record<string, string | null>) {
  setQuery(changes);
  focusTrials();
}

function focusTrials() {
  const browser = document.getElementById("trial-browser");
  browser?.focus({ preventScroll: true });
  requestAnimationFrame(() => browser?.scrollIntoView());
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
  const samples = filterSamples(rows, query);
  const counts = { invalid: 0, unknown: 0, issues: 0, unsolved: 0 };
  for (const row of samples) {
    if (row.evaluation === "invalid" || row.evaluation === "unknown") counts[row.evaluation]++;
    if (hasIssue(row)) counts.issues++;
    if (binaryResult(row, job) === false) counts.unsolved++;
  }
  const shown = filterResults(samples, job, query.get("result"));
  const page = resultPage(shown, query);
  const selection =
    activeFilters && !job.spec.samplePlan ? new Set(shown.map((r) => r.task)) : null;
  const patch = (changes: Record<string, string | null>) => setQuery({ page: null, ...changes });
  const reset = () => patch({ q: null, method: null, seed: null, task: null, result: null });
  const jump = (n: number) => showTrials({ page: n === 1 ? null : String(n) });
  const href = (row: ReviewRow) => reviewHref(job.id, query, row, page.page);
  const manySamples = !!job.spec.samplePlan || (job.spec.seeds ?? 1) > 1;
  return (
    <section id="trial-browser" tabIndex={-1} className="inspection-browser">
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
              aria-label="Search tasks or paste a trial or run ID"
              placeholder="Task or trial/run ID"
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
            <option value="invalid">Invalid ({counts.invalid})</option>
            <option value="unknown">Unknown ({counts.unknown})</option>
            <option value="issues">Evaluation issues ({counts.issues})</option>
            {job.capabilities?.scoreKind === "binary" && (
              <option value="unfinished">Unsolved ({counts.unsolved})</option>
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
          {job.spec.samplePlan ? (
            <SampleFilter
              items={job.spec.samplePlan.items}
              selected={seed}
              onSelect={(seed) => patch({ seed })}
            />
          ) : (
            manySamples && (
              <select
                className="input"
                aria-label="Seed"
                value={seed}
                onChange={(e) => patch({ seed: e.target.value })}
              >
                <option value="">All seeds</option>
                {Array.from({ length: job.spec.seeds ?? 1 }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    Seed {n}
                  </option>
                ))}
              </select>
            )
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
          {selection && selection.size > 0 && rows.some((r) => !selection.has(r.task)) && (
            <Link
              className="btn sm"
              href={taskSubsetHref(job.id, selection)}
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
          <JobMatrix
            job={job}
            summary={method ? summary.filter((s) => s.method === method) : summary}
            metric={metric}
            trials={page.rows}
            href={href}
            onViewAll={focusTrials}
          />
          <small>
            Filters apply to cells. Each mean covers the full configuration in this version.
          </small>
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
                const runId =
                  live?.state === "solving"
                    ? live.solveRunId
                    : live?.state === "verifying"
                      ? live.verifyRunId
                      : null;
                const attempt =
                  row.attempt ?? (live ? (live.priorAttempts?.length ?? 0) + 1 : undefined);
                const scoring =
                  row.scoring ?? (live?.outcome ? live.history.length + 1 : undefined);
                const cleanup = row.cleanup ?? o?.cleanup;
                const reason = row.unavailable ?? (o?.issues.join(" · ") || row.failure);
                return (
                  <tr key={row.id}>
                    <td className="wrap">
                      <Link href={href(row)} data-return-focus="">
                        {row.task}
                      </Link>
                      {(summary.length > 1 || manySamples) && (
                        <small>
                          {row.method}
                          {manySamples && ` · ${sampleLabel(row)}`}
                        </small>
                      )}
                      {reason && <small title={reason}>{reason}</small>}
                      {!!t?.history.length && t.state !== "done" && (
                        <small>
                          {t.history.at(-1)?.automaticRetry
                            ? "Retrying verification"
                            : "Rechecking saved output"}
                        </small>
                      )}
                    </td>
                    {!o && runId ? (
                      <PendingRun
                        id={runId}
                        phase={live?.state === "solving" ? "Solve" : "Verify"}
                      />
                    ) : (
                      <>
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
                      </>
                    )}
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

function SampleFilter({
  items,
  selected,
  onSelect,
}: {
  items: SamplePlan["items"];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const large = items.length > samplePageSize;
  const { choices, count, current, pages, start, end } = useMemo(
    () => sampleChoices(items, selected, large ? search : "", page),
    [items, selected, large, search, page],
  );
  const select = (
    <select
      className="input"
      aria-label="Initial state"
      value={selected}
      onChange={(e) => onSelect(e.target.value)}
    >
      <option value="">All samples</option>
      {selected && !choices.some((s) => s.sampleId === selected) && (
        <option value={selected}>Unavailable sample · {selected}</option>
      )}
      {choices.map((s) => (
        <option key={s.sampleId} value={s.sampleId}>
          {s.taskId} · init {s.initialStateId} · repeat {s.repetition}
        </option>
      ))}
    </select>
  );
  if (!large) return select;
  return (
    <div className="inspection-controls inspection-samples">
      <input
        className="input"
        type="search"
        aria-label="Find initial state"
        placeholder="Find initial state"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(0);
        }}
      />
      {select}
      <span className="row">
        <button
          type="button"
          className="btn sm"
          aria-label="Previous sample options"
          disabled={!current}
          onClick={() => setPage(current - 1)}
        >
          ‹
        </button>
        <small role="status">
          {count ? `${start + 1}–${end} of ${count} samples` : "No matching samples"}
        </small>
        <button
          type="button"
          className="btn sm"
          aria-label="Next sample options"
          disabled={current + 1 >= pages}
          onClick={() => setPage(current + 1)}
        >
          ›
        </button>
      </span>
    </div>
  );
}
