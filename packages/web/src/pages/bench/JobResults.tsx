import type { BenchReport } from "@zjunlp/orbit/contracts";
import {
  fmtCi,
  fmtMetric,
  formatOfficialCoverage,
  type MetricDef,
  SCORE,
} from "@zjunlp/orbit/metrics";
import { memo, useMemo } from "react";
import { CiBars, ciTitle, MetricSwitch } from "../../components/BenchMetrics.tsx";
import { IconChevron } from "../../components/icons.tsx";
import type { BenchJob, MethodSummary, Trial } from "../../lib/api.ts";
import { duration, formatTokenUsage } from "../../lib/format.ts";
import type { EvaluationProgress } from "./evaluation-detail.ts";
import { reportSummary, reviewRows } from "./inspection.ts";
import { MethodCard } from "./MethodCard.tsx";
import { showTrials, TrialBrowser } from "./TrialBrowser.tsx";

export const JobResults = memo(function JobResults({
  job,
  trials,
  progress,
  summary,
  report,
  metric,
  metrics,
  setMetric,
}: {
  job: BenchJob;
  trials: Trial[];
  progress: EvaluationProgress;
  summary: MethodSummary[];
  report?: BenchReport;
  metric: MetricDef;
  metrics: MetricDef[];
  setMetric: (name: string) => void;
}) {
  const rows = useMemo(
    () => reviewRows(job, trials, metric.name, report),
    [job, trials, metric.name, report],
  );
  const summaries = report ? reportSummary(report) : summary;
  const single = summaries.length === 1 ? summaries[0] : undefined;
  const { active, counts, stopping } = progress;
  const activeMetrics = report ? [metric] : metrics;
  return (
    <>
      {!report && active > 0 && (
        <div className="inspection-progress">
          <strong>
            {counts.done} / {trials.length} trials finished
          </strong>
          <progress max={trials.length} value={counts.done} aria-label="Evaluation progress" />
          {stopping ? (
            <span role="status">
              Cancellation requested · Waiting for remaining trials to finish
            </span>
          ) : (
            <>
              <span>
                {counts.pending} queued · {counts.solving} solving · {counts.verifying} verifying
              </span>
              {job.state !== "running" && <span>Rechecking saved output</span>}
            </>
          )}
        </div>
      )}
      <MetricSwitch metrics={activeMetrics} value={metric} onChange={setMetric} />
      {single ? (
        <div className="inspection-overview">
          <ScoreSummary
            summary={single}
            metric={metric}
            metrics={metrics}
            official={report ? (report.official ?? undefined) : job.official}
          />
          <Distribution trials={trials} report={report} />
        </div>
      ) : (
        summaries.length > 1 && (
          <section className="inspection-ranking">
            <div className="inspection-caption">
              {metric.label} by configuration <span>Mean over tasks · valid only</span>
            </div>
            <CiBars
              metric={metric}
              rows={summaries.map((s) => ({
                key: s.method,
                label: s.method,
                s: s.metrics[metric.name] ?? null,
              }))}
            />
          </section>
        )
      )}
      {(summaries.length > 1 || report || activeMetrics.length > 1) && (
        <details className="inspection-breakdown">
          <summary>
            Scoring details{" "}
            {report && (
              <span className="faint">
                {" "}
                · {report.aggregator} · Plan {report.planDigest.slice(7, 19)}
              </span>
            )}
          </summary>
          <div className="stats">
            {summaries.map((s) => (
              <div key={s.method}>
                <MethodCard
                  s={s}
                  method={job.spec.methods.find((x) => x.name === s.method)}
                  metric={metric}
                  others={activeMetrics.filter((m) => m.name !== metric.name)}
                  official={report ? (report.official ?? undefined) : job.official}
                />
                {report && (
                  <small className="muted">
                    Tokens including prior attempts ·{" "}
                    {formatTokenUsage(
                      report.methods.find((m) => m.method === s.method)?.tokenUsage,
                    )}
                  </small>
                )}
              </div>
            ))}
          </div>
        </details>
      )}
      <TrialBrowser job={job} rows={rows} summary={summaries} metric={metric} />
    </>
  );
});

function ScoreSummary({
  summary: s,
  metric,
  metrics,
  official,
}: {
  summary: MethodSummary;
  metric: MetricDef;
  metrics: MetricDef[];
  official?: BenchJob["official"];
}) {
  const st = s.metrics[metric.name];
  const pct = metric.name === SCORE && st ? st.mean : null;
  const off = s.official;
  const offMetric = metrics.find((m) => m.name === off?.metric);
  const pending = s.pending + s.unknown;
  return (
    <section>
      <div className="inspection-caption">
        {metric.label}
        <span>Orbit · valid only</span>
      </div>
      <div className="inspection-measures num">
        <div
          className={pct !== null ? "inspection-ring" : "inspection-stat"}
          title={ciTitle(st, metric)}
          style={
            pct !== null
              ? {
                  background: `conic-gradient(var(--leaf-fill) ${Math.max(0, Math.min(100, pct))}%,var(--surface-3) 0)`,
                }
              : undefined
          }
        >
          <div>
            <strong>{fmtMetric(st?.mean, metric)}</strong>
            <small>{st ? `${st.tasks} ${st.tasks === 1 ? "task" : "tasks"}` : "Not scored"}</small>
          </div>
        </div>
        <dl>
          <div>
            <dt>Valid</dt>
            <dd>
              {s.valid} / {s.trials}
            </dd>
          </div>
          <div className={s.invalid ? "inspection-alert" : ""}>
            <dt>Invalid</dt>
            <dd>
              {s.invalid ? (
                <button
                  type="button"
                  className="inspection-invalid"
                  aria-label={
                    s.invalid === 1
                      ? "Show 1 invalid trial"
                      : `Show all ${s.invalid} invalid trials`
                  }
                  onClick={() =>
                    showTrials({
                      q: null,
                      page: null,
                      task: null,
                      method: null,
                      seed: null,
                      result: "invalid",
                    })
                  }
                >
                  {s.invalid} <IconChevron size={12} />
                </button>
              ) : (
                0
              )}
            </dd>
          </div>
          {s.unknown > 0 && (
            <div>
              <dt>Unknown</dt>
              <dd>{s.unknown}</dd>
            </div>
          )}
          {s.pending > 0 && (
            <div>
              <dt>Pending</dt>
              <dd>{s.pending}</dd>
            </div>
          )}
          {st?.ci && (
            <div>
              <dt>95% CI</dt>
              <dd>{fmtCi(st, metric)}</dd>
            </div>
          )}
        </dl>
      </div>
      {st && st.trials !== s.valid && (
        <small>
          {st.trials} valid trials with a recorded {metric.label} value
        </small>
      )}
      {pending > 0 && (
        <small>
          {s.pending ? "Provisional · " : ""}
          {pending} pending or unknown
        </small>
      )}
      {metric.reference !== undefined && st && (
        <small>
          {fmtMetric(st.mean - metric.reference, metric, true)} vs reference{" "}
          {fmtMetric(metric.reference, metric)}
        </small>
      )}
      {off && official && (
        <div className="inspection-official">
          Official · {official.name}{" "}
          <strong>{offMetric ? fmtMetric(off.value, offMetric) : (off.value ?? "—")}</strong> ·{" "}
          {formatOfficialCoverage(off, s.trials)}
        </div>
      )}
    </section>
  );
}

const Distribution = memo(function Distribution({
  trials,
  report,
}: {
  trials: Trial[];
  report?: BenchReport;
}) {
  const times: number[] = [];
  let total = 0;
  if (report) {
    const m = report.methods[0];
    const ids = new Set(m?.entries.flatMap((e) => (e.solveRunId ? [e.solveRunId] : [])));
    total = ids.size;
    for (const c of m?.costs ?? [])
      if (ids.has(c.run) && c.wallSeconds !== null) times.push(c.wallSeconds * 1000);
  } else {
    for (const t of trials)
      if (t.state === "done") {
        total++;
        if (!t.endedAt) continue;
        const ms = Date.parse(t.endedAt) - Date.parse(t.createdAt);
        if (Number.isFinite(ms) && ms >= 0) times.push(ms);
      }
  }
  times.sort((a, b) => a - b);
  const max = times.at(-1) ?? 0;
  const n = max ? Math.min(12, Math.ceil(Math.sqrt(times.length))) : 1;
  const buckets = Array.from({ length: n }, () => 0);
  for (const time of times) {
    const k = max ? Math.min(n - 1, Math.floor((time / max) * n)) : 0;
    buckets[k] = (buckets[k] ?? 0) + 1;
  }
  const peak = Math.max(...buckets);
  const unit = report ? "runs" : "trials";
  return (
    <section>
      <div className="inspection-caption">
        {report ? "Selected solve duration" : "Time to trial result"}{" "}
        <span>
          {times.length} / {total} {unit} timed
        </span>
      </div>
      {times.length === 0 ? (
        <p className="muted">
          {report
            ? "No solve duration was recorded in this revision."
            : "Timing will appear when trial start and end times are available."}
        </p>
      ) : (
        <>
          <div className="inspection-histogram num">
            <span>{peak}</span>
            <div
              className="inspection-bins"
              role="img"
              aria-label={`${unit} per equal duration interval, 0 to ${duration(max)}: ${buckets.join(", ")}`}
            >
              {buckets.map((count, i) => (
                <div
                  key={String(i)}
                  title={`${duration((i * max) / n)} – ${duration(((i + 1) * max) / n)} · ${count} ${unit}`}
                  style={{
                    height: `${(count / peak) * 100}%`,
                    background: count === peak ? "var(--leaf-fill)" : undefined,
                  }}
                />
              ))}
            </div>
            <span>0</span>
            <div className="inspection-range">
              <span>0s</span>
              {n > 2 && <span>{duration(max / 2)}</span>}
              <span>{duration(max)}</span>
            </div>
          </div>
          <small>
            {report ? "Each adopted solve run counted once" : "Includes waiting and verification"} ·
            p50 {duration(times[Math.ceil(times.length * 0.5) - 1])} · p95{" "}
            {duration(times[Math.ceil(times.length * 0.95) - 1])}
          </small>
        </>
      )}
    </section>
  );
});
