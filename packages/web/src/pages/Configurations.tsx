import {
  fmtCi,
  fmtMetric,
  type MetricDef,
  primaryMetric,
  resolveMetrics,
} from "@zjunlp/orbit/metrics";
import { memo } from "react";
import { IconLayers } from "../components/icons.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { ReadStatus } from "../components/ReadStatus.tsx";
import { TopBar } from "../components/TopBar.tsx";
import { CopyButton, Empty, Link, Loading } from "../components/ui.tsx";
import { api, type MethodLine, type MethodRead, type MethodRevisionEntry } from "../lib/api.ts";
import { ago, dateTime, jobPath, trialPath } from "../lib/format.ts";
import { setQuery, useLocation } from "../lib/router.ts";
import { useHorizontalScroll, useScrollRestore } from "../lib/scroll.ts";
import { useAsync } from "../lib/use.ts";
import "./hub.css";
import "./bench/catalog.css";

const SCORE = primaryMetric(resolveMetrics([]));
type Result = MethodRevisionEntry["results"][number];

/** `codex · gpt-6.1-sol · high · cli 0.166.0 · bundle 1a2b3c` */
export function basisText(r: MethodRevisionEntry): string {
  const b = r.basis;
  return [
    b.agent,
    b.model ?? "default model",
    b.effort,
    b.cliVersion ? `cli ${b.cliVersion.replace(/^codex-cli /, "")}` : null,
    b.bundleDigest ? `bundle ${b.bundleDigest.slice(0, 8)}` : null,
    b.entrypoint,
    b.config ? `config ${Object.keys(b.config).length} keys` : null,
    b.candidateDigest ? `candidate ${b.candidateDigest.slice(7, 15)}` : null,
    b.policyDigest ? `policy ${b.policyDigest.slice(7, 15)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Results of a line on one benchmark, oldest first: one point per job. */
export function benchmarkSeries(
  line: MethodLine,
  benchmark: string,
  condition?: string,
  taskSet?: string,
) {
  return line.revisions
    .flatMap((r) =>
      r.results
        .filter(
          (x) =>
            x.benchmark === benchmark &&
            (!condition || x.condition === condition) &&
            (!taskSet || x.taskSet === taskSet),
        )
        .map((x) => ({ r, x })),
    )
    .sort((a, b) => (a.x.at < b.x.at ? -1 : 1));
}

export function ConfigurationsPage() {
  const loc = useLocation();
  const requestedMetric = loc.query.get("metric") ?? undefined;
  const methods = useAsync<MethodRead & { receivedAt: string }>(
    async (signal, previous) => ({
      ...(await api.methods(requestedMetric, signal, previous)),
      receivedAt: new Date().toISOString(),
    }),
    [requestedMetric],
    { resetKey: requestedMetric, poll: true, pollMs: 15000 },
  );
  const lines = (methods.data?.methods ?? []).filter((l) => l.revisions.length);
  const q = (loc.query.get("q") ?? "").trim().toLowerCase();
  const shown = lines
    .filter((l) => `${l.name} ${l.agents.join(" ")}`.toLowerCase().includes(q))
    .sort((a, b) => ((a.revisions[0]?.firstAt ?? "") < (b.revisions[0]?.firstAt ?? "") ? 1 : -1));
  const selectedName = loc.query.get("m");
  const selected =
    selectedName === null ? shown[0] : lines.find((line) => line.name === selectedName);
  const filters = {
    requestedBenchmark: loc.query.get("b"),
    requestedCondition: loc.query.get("c"),
    requestedTasks: loc.query.get("tasks"),
    requestedMetric,
  };
  const scrollKey = `configurations:${JSON.stringify([selected?.name, filters])}`;
  const scroll = useScrollRestore<HTMLDivElement>(scrollKey, !!selected);
  const hidden = selected && !shown.includes(selected);
  const clearSearch = () => setQuery({ q: null });
  const revisions = lines.reduce((n, l) => n + l.revisions.length, 0);
  const evaluations = new Set(
    lines.flatMap((l) => l.revisions.flatMap((r) => r.results.map((x) => x.job))),
  ).size;
  const compared = lines.reduce(
    (n, l) => n + l.revisions.flatMap((r) => r.results).filter((x) => x.versus).length,
    0,
  );
  return (
    <>
      <TopBar crumbs={[{ label: "Evaluations", href: "/bench" }, { label: "Setup history" }]} />
      <div ref={scroll} data-scroll-key={scrollKey} className="page configuration-history">
        <div className="page-pad col" style={{ gap: 16 }}>
          <PageHeader
            title="Setup history"
            description="Review models, agents and runtime settings across evaluations. Each recorded change starts a revision."
          >
            <Link className="btn primary" href="/bench/new">
              New evaluation
            </Link>
          </PageHeader>
          {requestedMetric !== undefined && (
            <p className="sub configuration-context">
              Requested metric: <strong>{requestedMetric}</strong>
            </p>
          )}
          <ReadStatus state={methods} label="configurations" />
          {!methods.data ? (
            methods.loading ? (
              <Loading what="Loading configurations" />
            ) : null
          ) : !lines.length && selectedName === null ? (
            <Empty title="No evaluation configurations yet" icon={<IconLayers size={36} />}>
              <p>
                An evaluation configuration records the Agent or policy, model, reasoning effort and
                optional instructions or skills used in an evaluation. Compare configuration
                versions on the same benchmark and task set.
              </p>
              <p>
                <Link className="btn primary" href="/bench/new">
                  Run a first evaluation
                </Link>
              </p>
            </Empty>
          ) : (
            <>
              <div className="hub-stats">
                <div className="hub-stat">
                  <b className="num">{lines.length}</b>
                  <span>named configurations</span>
                  <small className="faint">grouped by name across evaluations</small>
                </div>
                <div className="hub-stat">
                  <b className="num">{revisions}</b>
                  <span>configuration versions</span>
                  <small className="faint">model, reasoning effort and setup</small>
                </div>
                <div className="hub-stat">
                  <b className="num">{evaluations}</b>
                  <span>evaluations</span>
                  <small className="faint">recorded configuration results</small>
                </div>
                <div className="hub-stat good">
                  <b className="num">{compared}</b>
                  <span>paired comparisons</span>
                  <small className="faint">under matching evaluation conditions</small>
                </div>
              </div>
              <div className="hub-layout">
                <aside className="facets" aria-label="Evaluation configurations">
                  <input
                    className="input"
                    type="search"
                    placeholder="Search configurations"
                    aria-label="Search configurations"
                    value={loc.query.get("q") ?? ""}
                    onChange={(e) => setQuery({ q: e.target.value || null })}
                  />
                  <div className="facet">
                    {shown.map((l) => (
                      <button
                        key={l.name}
                        type="button"
                        className={`facet-item tall${selected?.name === l.name ? " on" : ""}`}
                        aria-pressed={selected?.name === l.name}
                        onClick={() => setQuery({ m: l.name, b: null, c: null, tasks: null })}
                      >
                        <span className="col" style={{ gap: 1, minWidth: 0 }}>
                          <b className="ellipsis">{l.name}</b>
                          <small className="faint ellipsis">{l.agents.join(", ")}</small>
                        </span>
                        <span className="num faint">{l.revisions.length}</span>
                      </button>
                    ))}
                    {!shown.length && <p className="sub">No configurations match the search.</p>}
                  </div>
                </aside>
                {selected ? (
                  <div className="col" style={{ gap: 12, minWidth: 0 }}>
                    {hidden && (
                      <div className="callout col" style={{ gap: 8 }}>
                        <span>Selected configuration is hidden by the search.</span>
                        <button type="button" className="btn sm" onClick={clearSearch}>
                          Clear configuration search
                        </button>
                      </div>
                    )}
                    <LineView line={selected} {...filters} scrollKey={scrollKey} />
                  </div>
                ) : selectedName !== null ? (
                  <UnavailableSelection
                    kind="configuration"
                    value={selectedName}
                    onReset={() => setQuery({ m: null, b: null, c: null, tasks: null })}
                  />
                ) : (
                  <Empty title="No matching configuration">
                    <button type="button" className="btn sm" onClick={clearSearch}>
                      Clear configuration search
                    </button>
                  </Empty>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

const LineView = memo(function LineView({
  line,
  scrollKey,
  requestedBenchmark,
  requestedCondition,
  requestedTasks,
  requestedMetric,
}: {
  line: MethodLine;
  scrollKey: string;
  requestedBenchmark: string | null;
  requestedCondition: string | null;
  requestedTasks: string | null;
  requestedMetric?: string;
}) {
  const table = useHorizontalScroll<HTMLElement>(scrollKey);
  const benchmarks = [...new Set(line.revisions.flatMap((r) => r.results.map((x) => x.benchmark)))];
  const benchmark = requestedBenchmark ?? benchmarks[0] ?? "";
  if (requestedBenchmark !== null && !benchmarks.includes(benchmark))
    return (
      <UnavailableSelection
        kind="benchmark"
        value={benchmark}
        onReset={() => setQuery({ b: null, c: null, tasks: null })}
      />
    );
  const all = benchmarkSeries(line, benchmark);
  const conditions = [...new Set(all.map(({ x }) => x.condition))];
  const condition = requestedCondition ?? all.at(-1)?.x.condition;
  if (requestedCondition !== null && !conditions.includes(requestedCondition))
    return (
      <UnavailableSelection
        kind="evaluation conditions"
        value={condition ?? ""}
        onReset={() => setQuery({ c: null, tasks: null })}
      />
    );
  const matching = all.filter(({ x }) => x.condition === condition);
  const taskSets = [...new Set(matching.map(({ x }) => x.taskSet))];
  const taskSet = requestedTasks ?? matching.at(-1)?.x.taskSet;
  if (requestedTasks !== null && !taskSets.includes(requestedTasks))
    return (
      <UnavailableSelection
        kind="task set"
        value={taskSet ?? ""}
        onReset={() => setQuery({ tasks: null })}
      />
    );
  const series = benchmarkSeries(line, benchmark, condition, taskSet);
  const metric = series[0]?.x.metric ?? SCORE;
  const metrics = series[0]?.x.metrics ?? [SCORE];
  if (requestedMetric !== undefined && !metrics.some((value) => value.name === requestedMetric))
    return (
      <UnavailableSelection
        kind="metric"
        value={requestedMetric}
        onReset={() => setQuery({ metric: null })}
      />
    );
  return (
    <div className="col" style={{ gap: 12, minWidth: 0 }}>
      <section className="card">
        <div className="card-h">
          <IconLayers size={14} /> {line.name}
          <span className="sub">
            {line.revisions.length} version{line.revisions.length === 1 ? "" : "s"} ·{" "}
            {line.agents.join(", ")}
          </span>
          <span className="spacer" />
          <span className="seg">
            {benchmarks.map((b) => (
              <button
                key={b}
                type="button"
                className={`btn sm${b === benchmark ? " on" : " ghost"}`}
                aria-pressed={b === benchmark}
                onClick={() => setQuery({ b, c: null, tasks: null })}
              >
                {b}
              </button>
            ))}
          </span>
        </div>
        <div className="card-b">
          <div className="method-filters">
            {conditions.length > 1 && (
              <label>
                Evaluation conditions
                <select
                  aria-label="Evaluation conditions"
                  className="input"
                  value={condition}
                  onChange={(e) => setQuery({ c: e.target.value, tasks: null })}
                >
                  {conditions.map((c, i) => (
                    <option key={c} value={c}>
                      Conditions {i + 1} · {c.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {taskSets.length > 1 && (
              <label>
                Task set
                <select
                  aria-label="Task set"
                  className="input"
                  value={taskSet}
                  onChange={(e) => setQuery({ tasks: e.target.value })}
                >
                  {taskSets.map((t) => (
                    <option key={t} value={t}>
                      {matching.find(({ x }) => x.taskSet === t)?.x.tasks} tasks · {t.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Metric
              <select
                aria-label="Metric"
                className="input"
                value={metric.name}
                onChange={(e) => setQuery({ metric: e.target.value })}
              >
                {metrics.map((m) => (
                  <option key={m.name} value={m.name}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <span className="faint">
              Valid trials · {metric.higherIsBetter ? "higher" : "lower"} is better
            </span>
          </div>
          <Trend series={series} metric={metric} />
          <p className="faint catalog-sub">
            Lines connect comparable results on the same task set. Dashed points are regression
            subsets; confirm improvements on the full set.
          </p>
        </div>
      </section>
      <section className="card">
        <div className="card-h">
          Configuration versions on {benchmark}
          <span className="sub">newest first · Δ is paired over tasks both versions ran</span>
        </div>
        <section
          className="matrix-wrap"
          {...table}
          aria-label="Configuration version results"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll the bounded version table
          tabIndex={0}
        >
          <table className="table hub-table method-table">
            <thead>
              <tr>
                <th>Version</th>
                <th>Configuration</th>
                <th>Source and notes</th>
                <th className="r">{metric.label} ± 95% CI</th>
                <th className="r">Δ vs previous</th>
                <th className="r" />
              </tr>
            </thead>
            <tbody>
              {[...series].reverse().map(({ r, x }) => (
                <RevisionRow key={`${r.revision}/${x.job}`} r={r} x={x} />
              ))}
            </tbody>
          </table>
        </section>
      </section>
      <section className="card">
        <div className="card-h">Compare configurations</div>
        <div className="card-b iterate">
          <ol>
            <li>
              Review the trial evidence first. Resolve execution or setup issues before retrying an
              invalid trial with the same configuration.
            </li>
            <li>
              Choose <b>Adjust configuration</b> on a trial to reuse its setup and change the model,
              reasoning effort or optional instructions and skills.
            </li>
            <li>
              Keep the benchmark conditions and task set consistent when comparing results. Check
              subset results on the full task set before drawing conclusions.
            </li>
          </ol>
        </div>
      </section>
    </div>
  );
});

function UnavailableSelection({
  kind,
  value,
  onReset,
}: {
  kind: string;
  value: string;
  onReset: () => void;
}) {
  return (
    <section className="card card-b col configuration-unavailable" role="alert" style={{ gap: 12 }}>
      <h2 className="section-title">
        Selected {kind} {kind === "evaluation conditions" ? "are" : "is"} unavailable
      </h2>
      <p>
        The saved link selects <code>{value || "(empty)"}</code>. This choice is not present in the
        loaded results.
      </p>
      <button type="button" className="btn sm" onClick={onReset}>
        Use available {kind}
      </button>
    </section>
  );
}

function RevisionRow({ r, x }: { r: MethodRevisionEntry; x: Result }) {
  const lineage = x.lineage === undefined ? r.lineage : x.lineage;
  const metric = x.metric ?? SCORE;
  const s = x.summary.metrics[metric.name];
  const v = x.versus;
  const d = v?.diff;
  const direction = d?.ci && d.ci[0] > 0 ? 1 : d?.ci && d.ci[1] < 0 ? -1 : 0;
  const sign = direction === 0 ? "flat" : direction > 0 === metric.higherIsBetter ? "up" : "down";
  return (
    <tr>
      <td>
        <span className="mono rev">{r.revision}</span> <CopyButton text={r.revision} />
        {r.identity && (
          <div className="mono catalog-sub" title={r.identity}>
            {r.identity.slice(0, 19)} <CopyButton text={r.identity} />
          </div>
        )}
        {r.approximate && !r.identity && (
          <div
            className="faint catalog-sub"
            title="Some execution details were unavailable when this configuration version was recorded"
          >
            approximate
          </div>
        )}
        <div className="faint catalog-sub">{dateTime(x.at)}</div>
      </td>
      <td className="mono catalog-sub" style={{ whiteSpace: "normal" }}>
        {basisText(r)}
      </td>
      <td>
        {lineage?.parentRef ? (
          <span className="mono" title={lineage.parentRef.identity}>
            Based on {lineage.parentRef.job}/{lineage.parentRef.method}
          </span>
        ) : lineage?.parent ? (
          <span className="mono">Based on {lineage.parent}</span>
        ) : (
          <span className="faint">no source configuration recorded</span>
        )}
        {lineage?.note && <div className="catalog-sub">{lineage.note}</div>}
        {(lineage?.informedBy ?? []).map((t) => (
          <Link key={t} className="chip link mono" href={trialPath(t.split(".")[0] ?? "", t)}>
            {t.split(".").pop()}
          </Link>
        ))}
      </td>
      <td className="r num">
        {fmtMetric(s?.mean, metric)} <span className="faint">{fmtCi(s, metric)}</span>
        <div className="faint catalog-sub">
          {x.summary.valid}/{x.summary.trials} valid · {x.tasks} tasks
        </div>
      </td>
      <td className={`r num delta-${sign ?? "none"}`}>
        {v ? (
          <>
            {d ? fmtMetric(d.mean, metric, true) : "—"}
            <div className="faint catalog-sub">
              vs {v.revision.slice(0, 6)} · {v.pairedTasks} paired
              {v.subset && <span className="chip warn">subset</span>}
            </div>
          </>
        ) : (
          <span className="faint">no comparable earlier result</span>
        )}
      </td>
      <td className="r nowrap">
        <Link className="btn sm" href={resultHref(x)}>
          {x.reportRevision ? `Report r${x.reportRevision}` : "Evaluation"}
        </Link>
        {v && (
          <>
            <Link className="btn sm ghost" href={compareHref(x)}>
              Compare
            </Link>
            <Link className="btn sm ghost" href={compareHref(x, true)}>
              Regressions
            </Link>
          </>
        )}
      </td>
    </tr>
  );
}

export function compareHref(x: Result, regressions = false): string {
  const v = x.versus;
  if (!v) return resultHref(x);
  const q = new URLSearchParams({
    jobs: `${v.job},${x.job}`,
    baselineJob: v.job,
    baselineMethod: v.method,
    targetJob: x.job,
    targetMethod: x.method,
    metric: (x.metric ?? SCORE).name,
  });
  if (regressions) q.set("change", "regressed");
  return `/bench/compare?${q}`;
}

export function resultHref(x: Result): string {
  return `${jobPath(x.job)}${x.reportRevision ? `?report=${x.reportRevision}` : ""}`;
}

function Trend({
  series,
  metric,
}: {
  series: { r: MethodRevisionEntry; x: Result }[];
  metric: MetricDef;
}) {
  if (!series.length) return <p className="faint">No result on this benchmark.</p>;
  const W = 720;
  const H = 190;
  const P = 44;
  const values = series.flatMap(({ x }) => {
    const s = x.summary.metrics[metric.name];
    return s ? [s.mean, ...(s.ci ?? [])] : [];
  });
  const low = metric.range?.[0] ?? Math.min(0, ...values);
  const high = metric.range?.[1] ?? Math.max(low + 1, ...values);
  const y = (v: number) =>
    H - P - ((Math.max(low, Math.min(high, v)) - low) / (high - low)) * (H - 2 * P);
  const pts = series.map(({ r, x }, i) => {
    const s = x.summary.metrics[metric.name];
    return {
      r,
      x,
      px: series.length === 1 ? W / 2 : P + (i * (W - 2 * P)) / (series.length - 1),
      py: s ? y(s.mean) : null,
      lo: s?.ci ? y(s.ci[0]) : null,
      hi: s?.ci ? y(s.ci[1]) : null,
    };
  });
  let previous: string | null = null;
  const path = pts
    .map((p) => {
      if (p.py === null) {
        previous = null;
        return "";
      }
      const command = `${previous && p.x.versus?.job === previous ? "L" : "M"}${p.px},${p.py}`;
      previous = p.x.job;
      return command;
    })
    .join(" ");
  const validPts = pts.filter((p): p is typeof p & { py: number } => p.py !== null);
  const firstPt = validPts[0];
  const lastPt = validPts[validPts.length - 1];
  const lastIndex = pts.length - 1;
  // Reserve 48 SVG units for each six-character revision and its gap.
  const labelStep = Math.ceil((lastIndex * 48) / (W - 2 * P));
  const baseline = H - P;
  const area =
    firstPt && lastPt && validPts.length >= 2
      ? `M${firstPt.px},${baseline} ${validPts.map((p) => `L${p.px},${p.py}`).join(" ")} L${lastPt.px},${baseline} Z`
      : "";
  return (
    <svg
      className="trend"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`${metric.label} by evaluation`}
    >
      <defs>
        <linearGradient id="orbit-trend-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.22" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[low, (low + high) / 2, high].map((v) => (
        <g key={v}>
          <line x1={P} x2={W - P} y1={y(v)} y2={y(v)} className="grid" />
          <text x={2} y={y(v) + 4} className="axis">
            {Number(v.toPrecision(3))}
            {metric.unit ?? ""}
          </text>
        </g>
      ))}
      {area && <path d={area} className="area" />}
      <path d={path} className="line" />
      {pts.map((p, i) => (
        <g key={p.x.job + p.r.revision}>
          {p.lo !== null && p.hi !== null && (
            <line x1={p.px} x2={p.px} y1={p.lo} y2={p.hi} className="ci" />
          )}
          {p.py !== null && (
            <Link
              href={resultHref(p.x)}
              tabIndex={-1}
              aria-label={`${p.r.revision}: ${fmtMetric(p.x.summary.metrics[metric.name]?.mean, metric)}, open ${p.x.reportRevision ? `report revision ${p.x.reportRevision}` : "evaluation"}`}
            >
              <circle
                cx={p.px}
                cy={p.py}
                r={5.5}
                className={p.x.versus?.subset ? "pt subset" : "pt"}
              >
                <title>
                  {p.r.revision} · {fmtMetric(p.x.summary.metrics[metric.name]?.mean, metric)} ·{" "}
                  {p.x.summary.valid}/{p.x.summary.trials} valid · {ago(p.x.at)}
                </title>
              </circle>
            </Link>
          )}
          {(i === lastIndex || (i % labelStep === 0 && i + labelStep <= lastIndex)) && (
            <text x={p.px} y={H - 12} className="axis" textAnchor="middle">
              {p.r.revision.slice(0, 6)}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
