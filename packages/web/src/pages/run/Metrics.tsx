import { useMemo, useState } from "react";
import { Chart } from "../../components/Chart.tsx";
import {
  keyMatcher,
  MetricControls,
  MetricPager,
  type MetricSnapshot,
  MetricsFeedback,
  type MetricView,
  sections,
  useMetricPage,
} from "../../components/MetricControls.tsx";
import { Empty, Loading } from "../../components/ui.tsx";
import { stats } from "../../lib/ema.ts";
import { num } from "../../lib/format.ts";
import type { Async } from "../../lib/use.ts";

export function MetricsTab({ read, active }: { read: Async<MetricSnapshot>; active: boolean }) {
  const metrics = read.data?.metrics;
  const [view, setView] = useState<MetricView>({ filter: "", smoothing: 0, logY: false });
  const [hover, setHover] = useState<Record<string, string>>({});
  const matches = useMemo(() => {
    const match = keyMatcher(view.filter);
    return metrics?.series.filter((s) => match(s.key)) ?? [];
  }, [metrics, view.filter]);
  const page = useMetricPage(matches.length, view.filter);
  const series = useMemo(
    () => matches.slice(page.start, page.end),
    [matches, page.start, page.end],
  );
  // Hovering re-renders on every cursor move; keep the summary scan out of that path.
  const statsByKey = useMemo(
    () => new Map(series.map((s) => [s.key, stats(s.points.map((p) => p[1]))])),
    [series],
  );
  if (!metrics)
    return (
      <div className="page-pad">
        <MetricsFeedback read={read} />
        {read.loading && <Loading what="Loading metrics" />}
      </div>
    );
  if (!metrics.series.length)
    return (
      <div className="page-pad">
        <MetricsFeedback read={read} />
        <Empty
          title={
            read.error
              ? "No metrics in the last successful read"
              : metrics.invalidLines || metrics.omittedValues
                ? "No usable metric values in this read"
                : metrics.pendingLine
                  ? "Waiting for a complete metrics line"
                  : active
                    ? "No metrics yet"
                    : "This run recorded no metrics"
          }
        >
          <p>
            Append one JSON object per line to <code>$ORBIT_METRICS</code>, e.g.
          </p>
          <p>
            <code>{'{"step": 100, "train/loss": 0.42, "eval/acc": 0.81}'}</code>
          </p>
        </Empty>
      </div>
    );
  const byKey = new Map(series.map((s) => [s.key, s]));
  return (
    <>
      <MetricControls view={view} set={(p) => setView({ ...view, ...p })} />
      <MetricPager page={page} />
      <div className="page-pad" style={{ flex: 1, overflow: "auto" }}>
        <div style={{ marginBottom: 12 }}>
          <MetricsFeedback read={read} />
        </div>
        {series.length === 0 && <Empty title="No metrics match this filter" />}
        {sections(series.map((s) => s.key)).map(([sec, keys]) => (
          <section key={sec} style={{ marginBottom: 18 }}>
            {sec && <h3 style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600 }}>{sec}</h3>}
            <div className="charts">
              {keys.map((k) => {
                const s = byKey.get(k);
                if (!s) return null;
                return (
                  <div key={k} className="card chart-card">
                    <div className="card-h">
                      <span className="mono">{k}</span>
                      <span className="hover-val">
                        {hover[k] || `last ${num(metrics.summary[k])}`}
                      </span>
                    </div>
                    <div className="plot">
                      <Chart
                        series={[{ label: k, color: "#58a6ff", points: s.points }]}
                        smoothing={view.smoothing}
                        logY={view.logY}
                        syncKey="run-metrics"
                        onHover={(vals, step) =>
                          setHover((h) => ({
                            ...h,
                            [k]:
                              step === null
                                ? ""
                                : `step ${num(step)} · ${num(vals[vals.length - 1]?.value)}`,
                          }))
                        }
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
        {series.length > 0 && (
          <section className="card" style={{ marginTop: 8, minWidth: 0 }}>
            <div className="card-h">Summary</div>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the horizontal metric table. */}
            <section aria-label="Metric statistics" tabIndex={0} style={{ overflowX: "auto" }}>
              <table className="table compact">
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th className="r">Last</th>
                    <th className="r">Min</th>
                    <th className="r">Max</th>
                    <th className="r">Points</th>
                    <th className="r">Last step</th>
                  </tr>
                </thead>
                <tbody>
                  {series.map((s) => {
                    const st = statsByKey.get(s.key);
                    return (
                      <tr key={s.key}>
                        <td className="mono">{s.key}</td>
                        <td className="r mono">{num(metrics.summary[s.key])}</td>
                        <td className="r mono muted">{num(s.min ?? st?.min)}</td>
                        <td className="r mono muted">{num(s.max ?? st?.max)}</td>
                        <td className="r mono faint">
                          {s.totalPoints ?? s.points.length}
                          {s.totalPoints !== undefined && <div>{s.points.length} plotted</div>}
                        </td>
                        <td className="r mono faint">{num(s.points[s.points.length - 1]?.[0])}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          </section>
        )}
      </div>
    </>
  );
}
