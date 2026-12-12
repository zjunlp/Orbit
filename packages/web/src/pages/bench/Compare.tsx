import { fmtCi, fmtMetric, verdict } from "@zjunlp/orbit/metrics";
import {
  CiBars,
  ciTitle,
  MetricSwitch,
  ScoreCell,
  useMetric,
} from "../../components/BenchMetrics.tsx";
import { IconCompare, IconX } from "../../components/icons.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { api, type BenchJob } from "../../lib/api.ts";
import { formatTokenUsage, jobPath } from "../../lib/format.ts";
import { setQuery, useLocation } from "../../lib/router.ts";
import { useAsync } from "../../lib/use.ts";
import { Conditions } from "./Conditions.tsx";
import { jobLabel } from "./common.tsx";
import { changedRows, linkedMethods, withBaseline } from "./conditions.ts";
import "./workflow.css";

const MAX_JOBS = 40;

export function BenchComparePage() {
  const loc = useLocation();
  const ids = [...new Set((loc.query.get("jobs") ?? "").split(",").filter(Boolean))];
  const methods = linkedMethods(ids, loc.query);
  const key = JSON.stringify({ ids, methods });
  const tooMany = ids.length > MAX_JOBS;
  const enabled = ids.length > 0 && !tooMany && methods !== null;
  const cmp = useAsync(
    async (signal) => ({
      value: enabled ? await api.benchCompare(ids, signal, methods) : null,
      receivedAt: new Date().toISOString(),
    }),
    [key],
    { resetKey: key, poll: enabled, pollMs: 5000 },
  );
  const c = cmp.data?.value;
  const legacy = Boolean(c && !c.jobs);
  const selected = useAsync(
    async (signal) => ({
      jobs: legacy ? await readConditions(ids, signal) : [],
      receivedAt: new Date().toISOString(),
    }),
    [key, legacy],
    { resetKey: `${key}:${legacy}` },
  );
  const jobs = c?.jobs ?? (legacy ? selected.data?.jobs : undefined);
  const byId = new Map(jobs?.map((job) => [job.id, job]));
  const choose = `/bench${ids.length ? `?sel=${ids.map(encodeURIComponent).join(",")}` : ""}`;
  const selectJobs = (next: string[]) =>
    setQuery({
      jobs: next.join(",") || null,
      ...(methods !== undefined && {
        baselineJob: null,
        baselineMethod: null,
        targetJob: null,
        targetMethod: null,
        baseline: null,
        target: null,
        change: null,
        metric: null,
      }),
    });

  return (
    <>
      <TopBar
        crumbs={[{ label: "Evaluations", href: "/bench" }, { label: "Compare configurations" }]}
      />
      <div className="page">
        <div className="page-pad col" style={{ gap: 16 }}>
          <section className="col" style={{ gap: 10 }} aria-label="Selected evaluations">
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              <h3 className="section-title">Selected evaluations ({ids.length})</h3>
              <Link className="btn sm" href={choose}>
                Choose evaluations
              </Link>
              {methods !== undefined && ids.length > 0 && (
                <button type="button" className="btn sm" onClick={() => selectJobs(ids)}>
                  Compare all configurations
                </button>
              )}
              {ids.length > 0 && (
                <button type="button" className="btn sm ghost" onClick={() => selectJobs([])}>
                  Clear selection
                </button>
              )}
            </div>
            {methods && (
              <p className="sub">Pairing uses only the two configurations shown below.</p>
            )}
            <div className="bench-comparison-selection">
              {ids.slice(0, MAX_JOBS).map((id, i) => {
                const job = byId.get(id);
                return (
                  <div key={id} className="bench-comparison-choice">
                    <div className="col" style={{ gap: 4, minWidth: 0 }}>
                      <Link href={jobPath(id)}>{job ? jobLabel(job) : id}</Link>
                      {methods && <span>Configuration · {methods[i]}</span>}
                      <span className="faint">
                        {job ? `${job.spec.benchmark} · ${job.state}` : "Saved evaluation"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn sm ghost"
                      aria-label={`Remove ${id} from comparison`}
                      title="Remove from comparison"
                      onClick={() => selectJobs(ids.filter((value) => value !== id))}
                    >
                      <IconX size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
          {tooMany ? (
            <div className="callout col" role="alert" style={{ gap: 8 }}>
              Select at most {MAX_JOBS} evaluations. {ids.length} are selected; the first {MAX_JOBS}{" "}
              are shown above.
              <button
                type="button"
                className="btn sm"
                onClick={() => selectJobs(ids.slice(0, MAX_JOBS))}
              >
                Keep first {MAX_JOBS} selections
              </button>
            </div>
          ) : methods === null ? (
            <div className="callout" role="alert">
              This configuration link must select one configuration from each of two evaluations.
              Open the comparison again from <Link href="/configurations">Configurations</Link>.
            </div>
          ) : ids.length === 0 ? (
            <Empty title="Pick jobs to compare" icon={<IconCompare size={36} />}>
              Choose evaluations to compare their configurations task by task on valid trials.
            </Empty>
          ) : (
            <>
              <ReadStatus state={cmp} label="comparison" />
              {legacy && <ReadStatus state={selected} label="evaluation conditions" />}
              {c ? (
                <>
                  {jobs ? (
                    <Conditions jobs={jobs} />
                  ) : selected.loading ? (
                    <Loading what="Loading evaluation conditions" />
                  ) : null}
                  <CompareView c={c} />
                </>
              ) : cmp.loading ? (
                <Loading what="Loading comparison" />
              ) : null}
            </>
          )}
        </div>
      </div>
    </>
  );
}

async function readConditions(ids: string[], signal: AbortSignal): Promise<BenchJob[]> {
  const queue = [...ids],
    jobs = new Map<string, BenchJob>(),
    errors: string[] = [];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      signal.throwIfAborted();
      try {
        jobs.set(id, (await api.benchJob(id, signal)).job);
      } catch (error) {
        signal.throwIfAborted();
        errors.push(`${id}: ${(error as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
  if (errors.length) throw new Error(errors.join("; "));
  return ids.flatMap((id) => jobs.get(id) ?? []);
}

type Compare = NonNullable<Awaited<ReturnType<typeof api.benchCompare>>>;

/** One metric of a comparison: task matrix, means, paired Δ to the first column, ranking bars. */
function CompareView({ c: original }: { c: Compare }) {
  const { query } = useLocation();
  const linkedBaseline = original.columns.find(
    (x) => x.jobId === query.get("baselineJob") && x.method === query.get("baselineMethod"),
  );
  const c = withBaseline(original, query.get("baseline") ?? linkedBaseline?.key ?? "");
  const [metric, setMetric] = useMetric(c.metrics);
  const st = c.stats[metric.name];
  const paired = st?.pairedTasks ?? 0;
  const base = c.columns[0]?.key;
  const col = (k: string) => st?.columns[k];
  const change = query.get("change") ?? "all";
  const target =
    c.columns.find((x) => x.key === query.get("target") && x.key !== base)?.key ??
    c.columns.find(
      (x) =>
        x.jobId === query.get("targetJob") &&
        x.method === query.get("targetMethod") &&
        x.key !== base,
    )?.key ??
    c.columns[1]?.key;
  const shown = changedRows(c, metric, base, target, change);
  const better = (a: number, b: number) => (metric.higherIsBetter ? a > b : a < b);
  return (
    <>
      <div className="bench-filters">
        <label>
          Baseline
          <select
            className="input"
            value={base ?? ""}
            onChange={(e) => setQuery({ baseline: e.target.value })}
          >
            {c.columns.map((column) => (
              <option key={column.key} value={column.key}>
                {column.key}
              </option>
            ))}
          </select>
        </label>
        {c.columns.length > 1 && (
          <>
            <label>
              Compare with
              <select
                className="input"
                value={target ?? ""}
                onChange={(e) => setQuery({ target: e.target.value })}
              >
                {c.columns
                  .filter((x) => x.key !== base)
                  .map((column) => (
                    <option key={column.key} value={column.key}>
                      {column.key}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Tasks
              <select
                className="input"
                value={change}
                onChange={(e) => setQuery({ change: e.target.value })}
              >
                {[
                  ["all", "All"],
                  ["improved", "Improved"],
                  ["regressed", "Regressed"],
                  ["unchanged", "Unchanged"],
                  ["unavailable", "No paired result"],
                ].map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        <span className="faint">
          {shown.length}/{c.rows.length} tasks · filters do not change summary statistics
        </span>
      </div>
      <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
        <MetricSwitch metrics={c.metrics} value={metric} onChange={setMetric} />
        <span className="faint">
          {metric.description ?? metric.label} · cells show the mean over valid trials (valid/total)
          ·{" "}
          <b>
            {paired} paired task{paired === 1 ? "" : "s"}
          </b>{" "}
          with comparable results across all displayed configurations · Δ shows the mean per-task
          difference from <b>{base}</b> with 95% CI
        </span>
      </div>
      <section className="card">
        <section
          className="bench-comparison-results"
          aria-label="Evaluation comparison results"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users must scroll the comparison table
          tabIndex={0}
        >
          <table className="table matrix">
            <thead>
              <tr>
                <th>Task</th>
                {c.columns.map((x) => (
                  <th key={x.key}>
                    <Link href={jobPath(x.jobId)}>{x.key}</Link>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const vals = r.values[metric.name] ?? {};
                const present = Object.values(vals).filter((v): v is number => v !== null);
                const best =
                  present.length > 1 ? present.reduce((a, b) => (better(a, b) ? a : b)) : null;
                return (
                  <tr key={r.task}>
                    <td className="mono">{r.task}</td>
                    {c.columns.map((x) => {
                      const v = vals[x.key] ?? null;
                      const n = r.counts[x.key] ?? "";
                      return (
                        <td key={x.key}>
                          {n === "" ? (
                            <span className="faint">—</span>
                          ) : (
                            <ScoreCell
                              value={v}
                              metric={metric}
                              evaluation={v === null ? "unknown" : "valid"}
                              note={n}
                              href={`${jobPath(x.jobId)}?view=list&task=${encodeURIComponent(r.task)}&method=${encodeURIComponent(x.method)}`}
                              title={
                                v === null
                                  ? "no valid trial with this metric"
                                  : v === best
                                    ? "best in row"
                                    : undefined
                              }
                            />
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {(["all", "paired"] as const).map((kind) => (
                <tr key={kind} className="mean">
                  <td>{kind === "all" ? "Mean (all tasks)" : `Mean (paired, ${paired})`}</td>
                  {c.columns.map((x) => {
                    const s = col(x.key)?.[kind] ?? null;
                    return (
                      <td key={x.key}>
                        <ScoreCell
                          value={s?.mean ?? null}
                          metric={metric}
                          evaluation={s ? "valid" : "unknown"}
                          note={fmtCi(s, metric) || undefined}
                          title={ciTitle(s, metric)}
                        />
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr className="mean">
                <td>Δ vs {base} (paired)</td>
                {c.columns.map((x, i) => {
                  const d = col(x.key)?.diff ?? null;
                  if (i === 0 || !d)
                    return (
                      <td key={x.key} className="faint">
                        {i === 0 ? "baseline" : "—"}
                      </td>
                    );
                  const v = verdict(d, metric);
                  return (
                    <td key={x.key} title={ciTitle(d, metric)}>
                      <span className={`mono delta ${v > 0 ? "up" : v < 0 ? "down" : ""}`}>
                        {fmtMetric(d.mean, metric, true)} <small>{fmtCi(d, metric)}</small>
                      </span>
                      <div className="faint" style={{ fontSize: 11 }}>
                        {v === 0 ? "not significant" : v > 0 ? "better" : "worse"}
                      </div>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <td>Tokens (all solve attempts)</td>
                {c.columns.map((x) => (
                  <td key={x.key}>{formatTokenUsage(x.tokenUsage)}</td>
                ))}
              </tr>
            </tbody>
          </table>
        </section>
      </section>
      <section className="card">
        <div className="card-h">
          Ranking{" "}
          <span className="sub">
            {metric.label} · {paired > 0 ? `paired tasks (${paired})` : "all tasks"}
          </span>
        </div>
        <div className="card-b">
          <CiBars
            metric={metric}
            rows={c.columns.map((x) => ({
              key: x.key,
              label: x.key,
              href: jobPath(x.jobId),
              s: (paired > 0 ? col(x.key)?.paired : col(x.key)?.all) ?? null,
            }))}
          />
        </div>
      </section>
    </>
  );
}
