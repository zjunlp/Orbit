import { fmtMetric, formatOfficialCoverage, type MetricDef } from "@zjunlp/orbit/metrics";
import { ciTitle, StatValue } from "../../components/BenchMetrics.tsx";
import type { BenchJob, MethodSummary } from "../../lib/api.ts";

import { EvalBar, summaryTitle } from "./common.tsx";
/** A method's headline: the selected metric ± CI, its gap to the reference, the other metrics. */
export function MethodCard({
  s,
  method,
  metric,
  others,
  official,
}: {
  s: MethodSummary;
  method: BenchJob["spec"]["methods"][number] | undefined;
  metric: MetricDef;
  others: MetricDef[];
  /** The benchmark's own rule, to label the official value; absent when none is declared. */
  official?: BenchJob["official"];
}) {
  const off = s.official;
  const offMetric = off
    ? (others.find((m) => m.name === off.metric) ?? (metric.name === off.metric ? metric : null))
    : null;
  const st = s.metrics[metric.name] ?? null;
  const gap = st && metric.reference !== undefined ? st.mean - metric.reference : null;
  const good = gap !== null && gap !== 0 && gap > 0 === metric.higherIsBetter;
  return (
    <div className="card card-b stat" title={summaryTitle(s)}>
      <span className="l">
        <b style={{ color: "var(--text)" }}>{s.method}</b>
        {method && (
          <span className="mono">
            {" "}
            · {method.agent}
            {method.candidate ? ` · candidate ${method.candidate.digest.slice(7, 15)}` : ""}
            {method.entrypoint ? ` · ${method.entrypoint}` : ""}
            {method.model ? ` · ${method.model}` : ""}
            {method.effort ? ` · ${method.effort}` : ""}
          </span>
        )}
      </span>
      <span className="v">
        <StatValue s={st} metric={metric} />
      </span>
      {gap !== null && (
        <span className={`l delta ${gap === 0 ? "" : good ? "up" : "down"}`}>
          {fmtMetric(gap, metric, true)} vs reference {fmtMetric(metric.reference, metric)}
        </span>
      )}
      <EvalBar s={s} />
      <span className="l">
        {s.valid}/{s.trials} valid · {s.invalid} invalid · {s.unknown} unknown
        {s.pending ? ` · ${s.pending} pending` : ""}
      </span>
      <span className="l">
        Orbit: valid trials only · {st?.tasks ?? 0} tasks · mean over tasks
        {s.pending ? " · provisional" : ""}
      </span>
      {off && official && (
        <span
          className="l"
          title={`${official.name}${official.version ? ` ${official.version}` : ""}: invalid trials ${official.errors === "fail" ? `count as ${official.failValue}` : "are left out"}; ${official.strata ? "equal groups per seed" : official.groupOnly ? "reported by group" : `mean over ${official.unit}s`}. Cancelled or unfinished samples are missing.`}
        >
          Official ({official.name}):{" "}
          <b>
            {off.value === null
              ? "—"
              : offMetric
                ? fmtMetric(off.value, offMetric)
                : off.value.toFixed(2)}
          </b>{" "}
          · {formatOfficialCoverage(off, s.trials)}
        </span>
      )}
      {off?.groups && (
        <details>
          <summary>Official scores by group</summary>
          {Object.entries(off.groups).map(([group, stats]) => (
            <div className="l" key={group}>
              {group} ·{" "}
              {stats.value === null
                ? "—"
                : offMetric
                  ? fmtMetric(stats.value, offMetric)
                  : stats.value.toFixed(2)}
              {stats.secondary != null &&
                ` · ${official?.groupMetric} ${stats.secondary.toFixed(3)}`}{" "}
              · n={stats.samples}
            </div>
          ))}
          {off.std != null && <div className="l">Across seeds · σ {off.std.toFixed(2)}</div>}
          {off.secondary != null && (
            <div className="l">
              {official?.groupMetric} {off.secondary.toFixed(3)} · σ {off.secondaryStd?.toFixed(3)}
            </div>
          )}
        </details>
      )}
      {others.length > 0 && (
        <div className="stat-more">
          {others.map((m) => (
            <span key={m.name} title={ciTitle(s.metrics[m.name], m)}>
              {m.label} <b>{fmtMetric(s.metrics[m.name]?.mean, m)}</b>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
