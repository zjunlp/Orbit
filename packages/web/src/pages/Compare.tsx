import { useMemo, useState } from "react";
import { Chart, type ChartSeries, type ChartValue, PALETTE } from "../components/Chart.tsx";
import { IconCompare, IconLayers, IconStar } from "../components/icons.tsx";
import {
  keyMatcher,
  MetricControls,
  MetricDiagnostics,
  MetricPager,
  type MetricView,
  useMetricPage,
} from "../components/MetricControls.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { CopyButton, Empty, Link, Loading, StateBadge, StateIcon } from "../components/ui.tsx";
import { api, HttpError, type Metrics, type Run } from "../lib/api.ts";
import { meanCurve } from "../lib/chart-data.ts";
import { stats } from "../lib/ema.ts";
import {
  ago,
  dateTime,
  duration,
  formatTokens,
  isActive,
  num,
  runDuration,
  runPath,
  runTitle,
  shellQuote,
} from "../lib/format.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { loadRun, reloadRuns, useRuns, useRunsState } from "../lib/runs-store.ts";
import { useAsync } from "../lib/use.ts";
import { MAX_COMPARE_RUNS, selectionHash } from "./runs/filters.tsx";

const lowerIsBetter = (k: string) =>
  /loss|err|perplex|ppl|mse|mae|rmse|time|latency|wer|cer/i.test(k);

const parameterValue = (value: string | undefined) =>
  value === undefined ? "(missing)" : value === "" ? '""' : value;

interface MetricRead {
  metrics?: Metrics;
  receivedAt?: string;
  error: string | null;
}

interface Row {
  key: string;
  label: string;
  color: string;
  runs: Run[];
  params: Record<string, string>;
  summary: Record<string, { mean: number; std: number; n: number; retained: number }>;
}

export function Compare() {
  const loc = useLocation();
  const all = useRuns();
  const { loaded, connected, runs: byId, error, refreshing, receivedAt } = useRunsState();
  const idsParam = loc.query.get("ids");
  const group = loc.query.get("group");
  const baseId = loc.query.get("base");
  // Pin a baseline outside the first page so changing the baseline cannot also swap a Run.
  const keepId = loc.query.get("keep") ?? baseId;
  // Seeds are averaged by default when they vary; ?agg=none shows every run.
  const agg = loc.query.get("agg");

  const requestedIds = useMemo(() => {
    if (idsParam) return [...new Set(idsParam.split(",").filter(Boolean))];
    if (!group) return [];
    return all
      .filter((r) => r.spec.group === group)
      .map((r) => r.id)
      .reverse();
  }, [all, idsParam, group]);
  const selectedIds = useMemo(() => {
    const ids = requestedIds.slice(0, MAX_COMPARE_RUNS);
    if (keepId && !ids.includes(keepId) && requestedIds.includes(keepId))
      ids[ids.length - 1] = keepId;
    return ids;
  }, [requestedIds, keepId]);
  const runs = useMemo(
    () => selectedIds.map((id) => byId.get(id)).filter((r): r is Run => Boolean(r)),
    [byId, selectedIds],
  );

  const missing = selectedIds.filter((id) => !byId.has(id));
  const lookup = useAsync(
    async (signal) => {
      const failures: Record<string, string> = {};
      if (!loaded) return failures;
      const queue = [...missing];
      const worker = async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
          signal.throwIfAborted();
          try {
            if (!(await loadRun(id, signal))) failures[id] = "Run no longer available";
          } catch (error) {
            signal.throwIfAborted();
            failures[id] =
              error instanceof HttpError && error.status === 404
                ? "Run not found"
                : (error as Error).message;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
      return failures;
    },
    [loaded],
    { resetKey: idsParam ? JSON.stringify([loaded, selectedIds]) : null },
  );

  // Each individual lookup updates the shared list. Read the available set at the start and
  // end of the batch, with normal polling in between if a lookup is slow.
  const resolving = loaded && lookup.loading && missing.length > 0;
  const runKey = resolving
    ? null
    : JSON.stringify(runs.map((r) => [r.id, r.state, r.cleanup, r.recordSync]));
  const collecting = runs.some(
    (r) => isActive(r.state) || r.cleanup === "pending" || r.recordSync === "pending",
  );
  const metricReads = useAsync<Record<string, MetricRead>>(
    async (signal, previous) => {
      const ids = runs.map((r) => r.id);
      const out: Record<string, MetricRead> = {};
      const worker = async () => {
        for (let id = ids.shift(); id !== undefined; id = ids.shift()) {
          signal.throwIfAborted();
          try {
            const metrics = await api.metrics(id, signal);
            out[id] = { metrics, receivedAt: new Date().toISOString(), error: null };
          } catch (error) {
            signal.throwIfAborted();
            out[id] = { ...previous?.[id], error: (error as Error).message };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, ids.length) }, worker));
      return out;
    },
    [runKey, connected],
    {
      poll: collecting || resolving,
      pollMs: 5000,
      resetKey: idsParam ? `ids:${selectedIds.join(",")}` : `group:${group}`,
    },
  );
  const metrics = useMemo(() => {
    const out: Record<string, Metrics> = {};
    for (const run of runs) {
      const value = metricReads.data?.[run.id]?.metrics;
      if (value) out[run.id] = value;
    }
    return out;
  }, [runs, metricReads.data]);
  const metricFailures = runs.filter((run) => metricReads.data?.[run.id]?.error);

  const [view, setView] = useState<MetricView>({ filter: "", smoothing: 0.6, logY: false });
  const [onlyDiff, setOnlyDiff] = useState(true);

  const paramKeys = useMemo(
    () => [...new Set(runs.flatMap((r) => Object.keys(r.spec.params)))],
    [runs],
  );
  const varying = useMemo(
    () => paramKeys.filter((k) => new Set(runs.map((r) => r.spec.params[k])).size > 1),
    [paramKeys, runs],
  );
  const aggKey =
    agg === null
      ? varying.includes("seed") && varying.length > 1
        ? "seed"
        : ""
      : paramKeys.includes(agg)
        ? agg
        : "";

  const base = runs.find((r) => r.id === baseId) ?? runs[0];
  const colorOf = useMemo(
    () => new Map(runs.map((r, i) => [r.id, PALETTE[i % PALETTE.length] as string])),
    [runs],
  );

  const metricKeys = useMemo(() => {
    const ks = new Set<string>();
    for (const r of runs) for (const s of metrics[r.id]?.series ?? []) ks.add(s.key);
    const match = keyMatcher(view.filter);
    return [...ks].filter(match).sort();
  }, [runs, metrics, view.filter]);

  const page = useMetricPage(metricKeys.length, JSON.stringify([selectedIds, group, view.filter]));
  const pageKeys = useMemo(
    () => metricKeys.slice(page.start, page.end),
    [metricKeys, page.start, page.end],
  );

  const rows = useMemo<Row[]>(() => {
    const groups = new Map<string, Run[]>();
    for (const r of runs) {
      const k = aggKey
        ? JSON.stringify(
            varying.filter((p) => p !== aggKey).map((p) => [p, r.spec.params[p] ?? null]),
          )
        : r.id;
      groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    return [...groups.entries()].map(([k, rs], i) => {
      const summary: Row["summary"] = {};
      for (const mk of pageKeys) {
        const vals = rs
          .map((r) => metrics[r.id]?.summary[mk])
          .filter((v): v is number => v !== undefined && Number.isFinite(v));
        if (!vals.length) continue;
        const s = stats(vals);
        summary[mk] = {
          mean: s.mean,
          std: s.std,
          n: vals.length,
          retained: rs.filter(
            (r) => metricReads.data?.[r.id]?.error && Number.isFinite(metrics[r.id]?.summary[mk]),
          ).length,
        };
      }
      const first = rs[0] as Run;
      return {
        key: k,
        label: aggKey
          ? varying
              .filter((p) => p !== aggKey)
              .map((p) => `${p}=${parameterValue(first.spec.params[p])}`)
              .join(" · ") || "all"
          : runTitle(first),
        color: aggKey ? (PALETTE[i % PALETTE.length] as string) : (colorOf.get(first.id) as string),
        runs: rs,
        params: first.spec.params,
        summary,
      };
    });
  }, [runs, aggKey, varying, pageKeys, metrics, metricReads.data, colorOf]);

  const baseRow = rows.find((r) => r.runs.some((x) => x.id === base?.id)) ?? rows[0];

  if (!loaded) return <Loading />;
  const readError =
    !idsParam && error ? (
      <ReadStatus
        label="runs"
        state={{
          data: receivedAt ? { receivedAt } : undefined,
          error,
          loading: refreshing,
          reload: reloadRuns,
        }}
      />
    ) : null;
  if (!idsParam && !group) return <ComparePicker runs={all} readError={readError} />;

  const title = group ?? `${runs.length} runs`;
  const tableKeys = pageKeys;
  return (
    <>
      <TopBar
        crumbs={[
          { label: "Runs", href: "/runs" },
          { label: "Compare runs", href: "/compare" },
          { label: title },
        ]}
      >
        {paramKeys.length > 0 && (
          <label className="row muted" style={{ gap: 6, fontSize: 12 }}>
            Aggregate over
            <select
              className="input"
              style={{ height: 26 }}
              value={aggKey}
              onChange={(e) => setQuery({ agg: e.target.value || "none" })}
            >
              <option value="">— none —</option>
              {paramKeys.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
        )}
      </TopBar>
      <MetricControls view={view} set={(p) => setView({ ...view, ...p })}>
        <span className="faint" style={{ fontSize: 12 }}>
          {runs.length} runs{runs.length === MAX_COMPARE_RUNS ? " (max)" : ""}
          {aggKey && ` → ${rows.length} groups (mean ± std over ${aggKey})`}
        </span>
      </MetricControls>
      <MetricPager page={page} />
      <div className="page">
        <div className="page-pad col" style={{ gap: 16 }}>
          {readError}
          {requestedIds.length > MAX_COMPARE_RUNS && (
            <div className="callout warn" role="status" style={{ flexWrap: "wrap" }}>
              <span className="grow">
                Comparing up to {MAX_COMPARE_RUNS} of {requestedIds.length} runs. Metrics and
                aggregates cover only the displayed runs.
              </span>
              <Link className="btn sm" href={`/runs?flat=1#${selectionHash(selectedIds)}`}>
                Edit comparison
              </Link>
            </div>
          )}
          {missing.length > 0 && (
            <section
              className="callout col"
              aria-label="Selected Run availability"
              style={{ minWidth: 0, overflowWrap: "anywhere" }}
            >
              <div
                className="row"
                style={{ flexWrap: "wrap", justifyContent: "space-between", gap: 10 }}
              >
                <strong role="status">
                  {lookup.loading
                    ? `Loading ${missing.length} selected runs…`
                    : `${missing.length} selected run${missing.length === 1 ? "" : "s"} unavailable`}
                </strong>
                <button
                  type="button"
                  className="btn sm"
                  disabled={lookup.loading}
                  aria-busy={lookup.loading}
                  onClick={lookup.reload}
                >
                  {lookup.loading ? "Loading selected runs…" : "Retry missing runs"}
                </button>
              </div>
              <span className="muted">
                {runs.length} of {selectedIds.length} selected runs loaded. Available runs stay in
                the comparison.
              </span>
              {!lookup.loading && (
                <ul style={{ margin: 0, paddingLeft: 20 }}>
                  {missing.map((id) => (
                    <li key={id}>
                      <Link href={runPath(id)}>{id}</Link>
                      {" — "}
                      {lookup.data?.[id] ?? "Run no longer available"}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {runs.length > 0 && (
            <section
              className="card col"
              aria-label="Comparison metrics"
              style={{ padding: 12, gap: 10, minWidth: 0, overflowWrap: "anywhere" }}
            >
              <div
                className="row"
                style={{ flexWrap: "wrap", justifyContent: "space-between", gap: 10 }}
              >
                <strong role="status">
                  {metricReads.loading
                    ? "Refreshing metrics…"
                    : resolving
                      ? "Loading selected runs before the next metrics update…"
                      : `Last refresh: ${runs.filter((r) => metricReads.data?.[r.id] && !metricReads.data[r.id]?.error).length} of ${runs.length} reads succeeded`}
                </strong>
                <button
                  type="button"
                  className="btn sm"
                  onClick={metricReads.reload}
                  disabled={metricReads.loading}
                  aria-busy={metricReads.loading}
                >
                  {metricReads.loading
                    ? "Refreshing metrics…"
                    : metricFailures.length
                      ? "Retry metrics"
                      : "Refresh metrics"}
                </button>
              </div>
              {collecting && (
                <span className="muted">
                  Records are still being collected; metrics update automatically.
                </span>
              )}
              {metricFailures.length > 0 && (
                <div className="callout col" role="alert">
                  <span>
                    Some metric reads failed. Charts and averages may be incomplete or out of date.
                    Previously loaded values are retained.
                  </span>
                  <ul style={{ margin: 0, paddingLeft: 20 }}>
                    {metricFailures.map((run) => (
                      <li key={run.id}>
                        <Link href={runPath(run.id)}>
                          {runTitle(run)} · {run.id}
                        </Link>
                        {" — "}
                        {metricReads.data?.[run.id]?.error}
                        <div className="muted">
                          {metricReads.data?.[run.id]?.receivedAt
                            ? `Last successful read ${dateTime(metricReads.data[run.id]?.receivedAt)}`
                            : "No successful metrics read yet"}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {runs.map((run) => {
                const value = metrics[run.id];
                return value ? (
                  <MetricDiagnostics
                    key={run.id}
                    metrics={value}
                    label={
                      <Link href={runPath(run.id)}>
                        {runTitle(run)} · {run.id}
                      </Link>
                    }
                  />
                ) : null;
              })}
            </section>
          )}
          {runs.length === 0 ? (
            readError || missing.length ? null : (
              <Empty title="No runs to compare" />
            )
          ) : (
            <>
              <section className="card" style={{ minWidth: 0 }}>
                <div className="card-h col" style={{ alignItems: "stretch", gap: 4 }}>
                  <strong>Latest metric values</strong>
                  <span className="muted" style={{ fontSize: 12, overflowWrap: "anywhere" }}>
                    Each Run contributes its last recorded value, possibly at a different step.
                    {aggKey &&
                      " Groups use the other recorded parameters. Mean ± sample standard deviation covers only runs with this metric; counts show coverage. Review configuration differences below."}
                  </span>
                </div>
                <section
                  aria-label="Latest metric comparison"
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the horizontal comparison table.
                  tabIndex={0}
                  style={{ overflowX: "auto" }}
                >
                  <table className="table">
                    <thead>
                      <tr>
                        <th style={{ width: 30 }} title="Baseline for deltas">
                          <IconStar size={12} />
                        </th>
                        <th>{aggKey ? "Group" : "Run"}</th>
                        {varying
                          .filter((p) => p !== aggKey)
                          .map((p) => (
                            <th key={p}>{p}</th>
                          ))}
                        <th>Tokens</th>
                        {tableKeys.map((k) => (
                          <th
                            key={k}
                            className="r"
                            title={lowerIsBetter(k) ? "lower is better" : "higher is better"}
                          >
                            {k} {lowerIsBetter(k) ? "↓" : "↑"}
                          </th>
                        ))}
                        {!aggKey && <th className="r">Duration</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => {
                        const isBase = row === baseRow;
                        const first = row.runs[0] as Run;
                        return (
                          <tr key={row.key} className={isBase ? "sel" : ""}>
                            <td>
                              <button
                                type="button"
                                className="btn ghost sm icon"
                                title="Use as baseline"
                                aria-pressed={isBase}
                                onClick={() =>
                                  setQuery({
                                    base: first.id,
                                    keep: requestedIds.length > MAX_COMPARE_RUNS ? keepId : null,
                                  })
                                }
                                style={{ color: isBase ? "var(--st-cancelled)" : undefined }}
                              >
                                <IconStar size={13} fill={isBase ? "currentColor" : "none"} />
                              </button>
                            </td>
                            <td>
                              <div className="row" style={{ gap: 8 }}>
                                <span
                                  style={{
                                    width: 10,
                                    height: 10,
                                    borderRadius: 3,
                                    background: row.color,
                                    flex: "none",
                                  }}
                                />
                                {aggKey ? (
                                  <>
                                    <span>{row.label}</span>
                                    <span className="row" style={{ gap: 3 }}>
                                      {row.runs.map((r) => (
                                        <Link
                                          key={r.id}
                                          href={`${runPath(r.id)}`}
                                          title={`${aggKey}=${r.spec.params[aggKey]} · ${r.state}`}
                                        >
                                          <StateIcon state={r.state} size={12} />
                                        </Link>
                                      ))}
                                    </span>
                                  </>
                                ) : (
                                  <>
                                    <StateIcon state={first.state} size={12} />
                                    <Link
                                      href={`${runPath(first.id)}`}
                                      style={{ color: "var(--text)" }}
                                      className="ellipsis"
                                    >
                                      {row.label}
                                    </Link>
                                  </>
                                )}
                              </div>
                              {row.runs.some((run) => metricReads.data?.[run.id]?.error) && (
                                <span className="faint">Metrics read failed</span>
                              )}
                            </td>
                            {varying
                              .filter((p) => p !== aggKey)
                              .map((p) => (
                                <td key={p} className="mono">
                                  {parameterValue(row.params[p])}
                                </td>
                              ))}
                            <td>
                              {row.runs.map((run) => (
                                <div key={run.id} title={`${run.id}: ${formatTokens(run.tokens)}`}>
                                  {formatTokens(run.tokens, true)}
                                </div>
                              ))}
                            </td>
                            {tableKeys.map((k) => (
                              <MetricCell
                                key={k}
                                k={k}
                                v={row.summary[k]}
                                base={isBase ? undefined : baseRow?.summary[k]}
                                showStd={Boolean(aggKey)}
                                total={row.runs.length}
                              />
                            ))}
                            {!aggKey && (
                              <td className="r num muted">{duration(runDuration(first))}</td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </section>
              </section>

              {metricKeys.length > 0 && (
                <div className="charts">
                  {pageKeys.map((k) => (
                    <CompareChart
                      key={k}
                      k={k}
                      rows={rows}
                      metrics={metrics}
                      view={view}
                      aggregate={Boolean(aggKey)}
                      reads={metricReads.data ?? {}}
                      colorOf={colorOf}
                    />
                  ))}
                </div>
              )}
              {metricKeys.length === 0 &&
                !metricReads.loading &&
                metricFailures.length === 0 &&
                runs.every((r) => metrics[r.id]) && (
                  <Empty
                    title={
                      runs.some((r) => metrics[r.id]?.series.length)
                        ? "No metrics match this filter"
                        : runs.some(
                              (r) => metrics[r.id]?.invalidLines || metrics[r.id]?.omittedValues,
                            )
                          ? "No usable metric values in these reads"
                          : runs.some((r) => metrics[r.id]?.pendingLine)
                            ? "Waiting for complete metrics lines"
                            : collecting
                              ? "No metrics yet"
                              : "These runs recorded no metrics"
                    }
                  />
                )}
              <ConfigDiff
                runs={runs}
                base={base}
                colorOf={colorOf}
                onlyDiff={onlyDiff}
                setOnlyDiff={setOnlyDiff}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function MetricCell({
  k,
  v,
  base,
  showStd,
  total,
}: {
  k: string;
  v?: Row["summary"][string];
  base?: { mean: number };
  showStd: boolean;
  total: number;
}) {
  const coverage = showStd ? (
    <div className="faint" style={{ fontSize: 11, fontFamily: "var(--font-sans)" }}>
      {v?.n ?? 0}/{total} runs{v?.retained ? ` · ${v.retained} retained` : ""}
    </div>
  ) : null;
  if (!v) return <td className="r faint">—{coverage}</td>;
  let delta: React.ReactNode = null;
  if (base && Number.isFinite(base.mean) && base.mean !== 0) {
    const d = (v.mean - base.mean) / Math.abs(base.mean);
    const better = lowerIsBetter(k) ? d < 0 : d > 0;
    if (Math.abs(d) >= 0.0005)
      delta = (
        <span
          style={{ color: better ? "var(--add-fg)" : "var(--del-fg)", fontSize: 11, marginLeft: 6 }}
        >
          {d > 0 ? "+" : ""}
          {(d * 100).toFixed(1)}%
        </span>
      );
  }
  return (
    <td className="r mono num">
      {num(v.mean)}
      {showStd && v.n > 1 && <span className="faint"> ±{num(v.std)}</span>}
      {delta}
      {coverage}
    </td>
  );
}

function CompareChart(props: {
  k: string;
  rows: Row[];
  metrics: Record<string, Metrics>;
  view: MetricView;
  aggregate: boolean;
  reads: Record<string, MetricRead>;
  colorOf: Map<string, string>;
}) {
  const { k, rows, metrics, view, aggregate, reads, colorOf } = props;
  const [hover, setHover] = useState<{ step: number | null; vals: ChartValue[] }>({
    step: null,
    vals: [],
  });
  const prepared = useMemo(() => {
    const series: ChartSeries[] = [];
    const coverage = rows.map((row) => {
      const entries = row.runs.flatMap((run) => {
        const metric = metrics[run.id]?.series.find((s) => s.key === k);
        return metric?.points.length ? [{ run, metric }] : [];
      });
      const mean = aggregate ? meanCurve(entries.map(({ metric }) => metric.points)) : [];
      if (aggregate) {
        if (entries.length > 1 || !mean.length)
          for (const { run, metric } of entries)
            series.push({
              label: `${runTitle(run)} · ${run.id}`,
              color: mean.length ? row.color : (colorOf.get(run.id) ?? row.color),
              points: metric.points,
              faint: mean.length > 0,
            });
        if (mean.length)
          series.push({ label: row.label, color: row.color, points: mean, emphasis: true });
      } else {
        const first = entries[0];
        if (first)
          series.push({
            label: `${row.label} · ${row.key}`,
            color: row.color,
            points: first.metric.points,
          });
      }
      return {
        key: row.key,
        label: row.label,
        total: row.runs.length,
        available: entries.length,
        shared: mean.length,
        retained: entries.filter(({ run }) => reads[run.id]?.error).length,
        sampled: entries.some(
          ({ metric }) => (metric.totalPoints ?? metric.points.length) > metric.points.length,
        ),
        limitedSteps: aggregate && entries.some(({ metric }) => mean.length < metric.points.length),
      };
    });
    return { series, coverage };
  }, [rows, metrics, k, aggregate, reads, colorOf]);
  const { series, coverage } = prepared;
  if (!series.length && !aggregate) return null;
  const unavailable = coverage.filter((g) => g.available > 0 && g.shared === 0);
  const partial = coverage.some(
    (g) => g.available < g.total || g.retained > 0 || g.sampled || g.limitedSteps || !g.shared,
  );
  const shown = hover.vals
    .filter((v) => v.value !== null && !series[v.seriesIndex]?.faint)
    .sort((a, b) => (b.value as number) - (a.value as number));
  const legend =
    hover.step !== null
      ? shown
      : series.flatMap((s, seriesIndex) => (s.faint ? [] : [{ ...s, seriesIndex }]));
  return (
    <div className="card chart-card">
      <div className="card-h">
        <span className="mono">{k}</span>
        <span className="hover-val">{hover.step !== null ? `step ${num(hover.step)}` : ""}</span>
      </div>
      {series.length > 0 && (
        <>
          <div className="plot">
            <Chart
              series={series}
              smoothing={view.smoothing}
              logY={view.logY}
              syncKey="compare"
              onHover={(vals, step) => setHover({ vals, step })}
            />
          </div>
          <div className="legend" style={{ padding: "4px 12px 10px", minHeight: 26 }}>
            {legend.slice(0, 8).map((s) => (
              <span key={s.seriesIndex} style={{ "--c": s.color } as React.CSSProperties}>
                <i />
                <span className="ellipsis" title={s.label} style={{ maxWidth: 180 }}>
                  {s.label}
                </span>
                {"value" in s && <b className="mono">{num(s.value as number)}</b>}
              </span>
            ))}
          </div>
        </>
      )}
      {aggregate && (
        <div className="card-b col" style={{ gap: 8, minWidth: 0, overflowWrap: "anywhere" }}>
          {unavailable.length > 0 && (
            <span className="muted" role="status">
              No shared displayed steps for {unavailable.length} group
              {unavailable.length === 1 ? "" : "s"}; showing individual Run curves.
            </span>
          )}
          <details open={partial} aria-label={`${k} aggregate coverage`}>
            <summary>
              {coverage.filter((g) => g.shared > 0).length}/{coverage.length} group mean curves ·
              coverage
            </summary>
            <div className="col" style={{ gap: 8, paddingTop: 8 }}>
              <span className="muted">
                Means use shared displayed steps from available runs. Retained = last successful
                read.
              </span>
              {coverage.map((g) => (
                <div key={g.key} className="col" style={{ gap: 2 }}>
                  <b>{g.label}</b>
                  <span>
                    {g.available}/{g.total} runs with points ·{" "}
                    {g.available
                      ? `${g.shared} shared displayed step${g.shared === 1 ? "" : "s"}`
                      : "No recorded points"}
                  </span>
                  {g.retained > 0 && (
                    <span className="muted">
                      {g.retained} retained read{g.retained === 1 ? "" : "s"}
                    </span>
                  )}
                  {g.sampled && (
                    <span className="muted">
                      Curves sampled for display; shared steps cover only the displayed points.
                    </span>
                  )}
                </div>
              ))}
            </div>
          </details>
        </div>
      )}
    </div>
  );
}

function configRows(r: Run): Record<string, string> {
  const s = r.spec;
  const out: Record<string, string> = {
    command: shellQuote(s.command),
    image: r.image ?? s.image ?? s.dockerfile ?? "",
    resources: `${s.resources.gpus} GPU · ${s.resources.cpus} CPU · ${s.resources.memGB} GB`,
    commit: r.code ? `${r.code.branch ?? ""}@${r.code.commit?.slice(0, 10) ?? "none"}` : "—",
    "uncommitted files": r.code?.changedFiles.join(", ") || "—",
    state: r.state,
    exit: r.exitCode === null ? "—" : String(r.exitCode),
    agent: r.spec.agent
      ? `${r.spec.agent.harness} ${r.spec.agent.sessionId?.slice(0, 8) ?? ""}`
      : "—",
  };
  for (const [k, v] of Object.entries(s.params)) out[`param ${k}`] = v;
  for (const [k, v] of Object.entries(s.env)) out[`env ${k}`] = v;
  for (const [k, v] of Object.entries(s.tags)) out[`tag ${k}`] = v;
  return out;
}

function ConfigDiff({
  runs,
  base,
  colorOf,
  onlyDiff,
  setOnlyDiff,
}: {
  runs: Run[];
  base: Run | undefined;
  colorOf: Map<string, string>;
  onlyDiff: boolean;
  setOnlyDiff: (b: boolean) => void;
}) {
  const cfg = runs.map(configRows);
  const keys = [...new Set(cfg.flatMap((c) => Object.keys(c)))];
  const differs = (k: string) => new Set(cfg.map((c) => c[k])).size > 1;
  const shown = onlyDiff ? keys.filter(differs) : keys;
  const bi = Math.max(
    0,
    runs.findIndex((r) => r.id === base?.id),
  );
  return (
    <section className="card" style={{ overflow: "auto" }}>
      <div className="card-h">
        Configuration
        <span className="sub">{keys.filter(differs).length} fields differ</span>
        <div className="spacer" />
        <div className="seg">
          <button type="button" className={onlyDiff ? "on" : ""} onClick={() => setOnlyDiff(true)}>
            Only differences
          </button>
          <button type="button" className={onlyDiff ? "" : "on"} onClick={() => setOnlyDiff(false)}>
            All fields
          </button>
        </div>
      </div>
      {shown.length === 0 ? (
        <div className="card-b faint">All compared fields are identical.</div>
      ) : (
        <table className="table compact">
          <thead>
            <tr>
              <th>Field</th>
              {runs.map((r) => (
                <th key={r.id} style={{ textTransform: "none", letterSpacing: 0 }}>
                  <span className="row" style={{ gap: 6 }}>
                    <span
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 2,
                        background: colorOf.get(r.id),
                      }}
                    />
                    <Link
                      href={runPath(r.id)}
                      className="ellipsis"
                      title={`${runTitle(r)} · ${r.id}`}
                      style={{ maxWidth: 160 }}
                    >
                      {runTitle(r)} · {r.id}
                    </Link>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((k) => (
              <tr key={k}>
                <td className="muted">{k}</td>
                {cfg.map((c, i) => {
                  const v = parameterValue(c[k]);
                  const diff = i !== bi && c[k] !== cfg[bi]?.[k];
                  return (
                    <td
                      key={String(i)}
                      className="mono"
                      title={v}
                      style={{ background: diff ? "var(--mark)" : undefined, maxWidth: 260 }}
                    >
                      {v}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const exampleSweep =
  "orbit sweep --image python:3.12-slim --no-project --cpus 1 --mem 1 -p seed=1,2,3 -- echo '{seed}'";

function ComparePicker({ runs, readError }: { runs: Run[]; readError: React.ReactNode }) {
  const groups = useMemo(() => {
    const m = new Map<string, Run[]>();
    for (const r of runs) {
      const group = r.spec.group;
      if (!group) continue;
      const list = m.get(group);
      if (list) list.push(r);
      else m.set(group, [r]);
    }
    return [...m.entries()];
  }, [runs]);
  return (
    <>
      <TopBar crumbs={[{ label: "Runs", href: "/runs" }, { label: "Compare runs" }]} />
      <div className="page">
        <div className="page-pad">
          {readError}
          {groups.length === 0 ? (
            !readError && (
              <Empty title="Nothing to compare yet" icon={<IconCompare size={30} />}>
                <p>
                  Select runs with <code>x</code> in the <Link href="/runs">Runs list</Link>, or
                  launch a sample sweep.
                </p>
                <div
                  className="cmd"
                  style={{ textAlign: "left", paddingRight: 42, wordBreak: "normal" }}
                >
                  {exampleSweep}
                  <span className="copy">
                    <CopyButton text={exampleSweep} title="Copy sweep command" />
                  </span>
                </div>
              </Empty>
            )
          ) : (
            <>
              <p className="muted" style={{ marginTop: 0 }}>
                Pick a group, or select individual runs with <kbd>x</kbd> in the Runs list and press{" "}
                <kbd>c</kbd>.
              </p>
              <div className="gpus">
                {groups.map(([g, rs]) => (
                  <Link
                    key={g}
                    href={`/compare?group=${encodeURIComponent(g)}`}
                    className="gpu"
                    style={{ color: "var(--text)", textDecoration: "none" }}
                  >
                    <div className="row">
                      <IconLayers size={15} />
                      <b className="ellipsis">{g}</b>
                    </div>
                    <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                      {rs.slice(0, 24).map((r) => (
                        <StateIcon key={r.id} state={r.state} size={12} />
                      ))}
                    </div>
                    <div className="faint" style={{ fontSize: 12 }}>
                      {rs.length} runs · {ago(rs[0]?.createdAt)}
                    </div>
                  </Link>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

export { StateBadge };
