import { comparisonMetric, fmtCi, fmtMetric, verdict } from "@zjunlp/orbit/metrics";
import { memo, useMemo } from "react";
import {
  CiBars,
  ciTitle,
  MetricSwitch,
  ScoreCell,
  useMetric,
} from "../../components/BenchMetrics.tsx";
import { IconCompare, IconX } from "../../components/icons.tsx";
import { Pager, pageRange } from "../../components/Pager.tsx";
import { ReadStatus } from "../../components/ReadStatus.tsx";
import { TopBar } from "../../components/TopBar.tsx";
import { Empty, Link, Loading } from "../../components/ui.tsx";
import { api, type BenchCompare, type BenchJob, type ComparisonRead } from "../../lib/api.ts";
import { formatTokenUsage, jobPath } from "../../lib/format.ts";
import { setQuery, useHistoryEntry, useLocation } from "../../lib/router.ts";
import { useHorizontalScroll, useScrollRestore } from "../../lib/scroll.ts";
import { useAsync } from "../../lib/use.ts";
import { Conditions } from "./Conditions.tsx";
import { jobLabel } from "./common.tsx";
import {
  availablePair,
  changedRows,
  comparisonPair,
  MAX_COMPARE_JOBS,
  pairQuery,
  withBaseline,
} from "./conditions.ts";
import "./workflow.css";

const SavedConditions = memo(Conditions);

export function BenchComparePage() {
  const loc = useLocation();
  const ids = [...new Set((loc.query.get("jobs") ?? "").split(",").filter(Boolean))];
  const key = ids.join(",");
  const tooMany = ids.length > MAX_COMPARE_JOBS;
  const enabled = ids.length > 0 && !tooMany;
  const cmp = useAsync<ComparisonRead & { receivedAt: string }>(
    async (signal, previous) => ({
      ...(await api.benchCompare(ids, signal, previous)),
      receivedAt: new Date().toISOString(),
    }),
    [key],
    { enabled, resetKey: key, poll: enabled, pollMs: 5000 },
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
  const pair = c && comparisonPair(c.columns, loc.query);
  const { position, scope } = useHistoryEntry();
  const scrollKey = `comparison:${position}:${loc.query}`;
  const ready = !!pair && (!legacy || !selected.loading);
  const scroll = useScrollRestore<HTMLDivElement>(scrollKey, ready, scope);
  const selectJobs = (next: string[]) => {
    const remaining = c?.columns.filter((x) => next.includes(x.jobId)) ?? [];
    const { baseline, target } = availablePair(remaining, pair?.baseline, pair?.target);
    setQuery(
      {
        jobs: next.join(",") || null,
        page: null,
        ...((pair || !next.length) && pairQuery(baseline, target)),
      },
      { replace: false },
    );
  };

  return (
    <>
      <TopBar
        crumbs={[{ label: "Evaluations", href: "/bench" }, { label: "Compare evaluations" }]}
      />
      <div className="page" ref={scroll} data-scroll-key={ready ? scrollKey : undefined}>
        <div className="page-pad col" style={{ gap: 16 }}>
          <section className="col" style={{ gap: 10 }} aria-label="Selected evaluations">
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              <h3 className="section-title">Selected evaluations ({ids.length})</h3>
              <Link className="btn sm" href={choose}>
                Choose evaluations
              </Link>
              {ids.length > 0 && (
                <button type="button" className="btn sm ghost" onClick={() => selectJobs([])}>
                  Clear selection
                </button>
              )}
            </div>
            <div className="bench-comparison-selection">
              {ids.slice(0, MAX_COMPARE_JOBS).map((id) => {
                const job = byId.get(id);
                return (
                  <div key={id} className="bench-comparison-choice">
                    <div className="col" style={{ gap: 4, minWidth: 0 }}>
                      <Link href={jobPath(id)}>{job ? jobLabel(job) : id}</Link>
                      <span className="faint">
                        {job ? `${job.spec.benchmark} · ${job.state}` : "Saved evaluation"}
                        {job?.spec.name && job.spec.name !== id && ` · ${id}`}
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
              Select at most {MAX_COMPARE_JOBS} evaluations. {ids.length} are selected; the first{" "}
              {MAX_COMPARE_JOBS} are shown above.
              <button
                type="button"
                className="btn sm"
                onClick={() => selectJobs(ids.slice(0, MAX_COMPARE_JOBS))}
              >
                Keep first {MAX_COMPARE_JOBS} selections
              </button>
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
                    <SavedConditions jobs={jobs} />
                  ) : selected.loading ? (
                    <Loading what="Loading evaluation conditions" />
                  ) : null}
                  {pair ? (
                    <CompareView
                      c={c}
                      jobs={jobs}
                      {...pair}
                      stale={!!cmp.error}
                      scrollKey={scrollKey}
                    />
                  ) : (
                    <div role="alert" className="callout">
                      The selected baseline and comparison setup are unavailable or identical.{" "}
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => setQuery(pairQuery(), { replace: false })}
                      >
                        Use available setups
                      </button>
                    </div>
                  )}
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
        jobs.set(id, await api.benchJobOnly(id, signal));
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

/** One metric of a comparison: task matrix, means, paired Δ to the first column, ranking bars. */
const CompareView = memo(function CompareView({
  c: original,
  jobs,
  baseline,
  target: selected,
  stale,
  scrollKey,
}: {
  c: BenchCompare;
  jobs?: BenchJob[];
  stale: boolean;
  scrollKey: string;
} & NonNullable<ReturnType<typeof comparisonPair>>) {
  const { query } = useLocation();
  const scroll = useHorizontalScroll<HTMLElement>(scrollKey);
  const base = baseline?.key;
  const target = selected?.key;
  const c = useMemo(() => withBaseline(original, base ?? "", jobs), [original, base, jobs]);
  const [metric] = useMetric(c.metrics);
  const jobHref = (id: string) => `${jobPath(id)}?metric=${encodeURIComponent(metric.name)}`;
  const st = c.stats[metric.name];
  const { forJob } = comparisonMetric(jobs, metric, c.columns);
  const paired = st?.pairedTasks ?? 0;
  const col = (k: string) => st?.columns[k];
  const change = query.get("change") ?? "all";
  const search = query.get("q") ?? "";
  const term = search.trim().toLowerCase();
  const rows = changedRows(c, metric, base, target, change);
  const shown = term ? rows.filter((row) => row.task.toLowerCase().includes(term)) : rows;
  const range = pageRange(shown.length, query.get("page"));
  const column = (key: string) => c.columns.find((x) => x.key === key);
  const delta = target ? col(target)?.diff : null;
  const shared = new Set(st?.pairedTaskIds);
  const comparable = (task: string) => !st?.pairedTaskIds || shared.has(task);
  const better = (a: number, b: number) => (metric.higherIsBetter ? a > b : a < b);
  return (
    <>
      <div className="bench-filters">
        <label>
          Baseline
          <select
            className="input"
            value={base ?? ""}
            onChange={(e) => {
              const next = column(e.target.value);
              const other =
                query.has("target") || query.has("targetJob")
                  ? selected
                  : original.columns.find((x) => x !== next);
              setQuery(pairQuery(next, next === other ? baseline : other), { replace: false });
            }}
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
                onChange={(e) =>
                  setQuery(pairQuery(baseline, column(e.target.value)), { replace: false })
                }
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
                onChange={(e) =>
                  setQuery({ change: e.target.value, page: null }, { replace: false })
                }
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
        <label>
          Find task
          <input
            className="input"
            type="search"
            placeholder="Task ID"
            value={search}
            onChange={(e) => setQuery({ q: e.target.value, page: null })}
          />
        </label>
        <span className="faint" role="status">
          {shown.length}/{c.rows.length} tasks · filters do not change summary statistics
        </span>
      </div>
      <div className="comparison-overview">
        <MetricSwitch
          metrics={c.metrics}
          value={metric}
          onChange={(name) => setQuery({ metric: name, page: null }, { replace: false })}
        />
        <div className="comparison-counts">
          <b>{stale ? "Last loaded results" : "Current results"}</b>
          <span>
            {paired} of {c.rows.length} tasks shared by all setups
          </span>
          {target &&
            (delta ? (
              <span>
                Δ <b>{fmtMetric(delta.mean, metric, true)}</b> {fmtCi(delta, metric)} ·{" "}
                {delta.tasks} paired {delta.tasks === 1 ? "task" : "tasks"} vs baseline
              </span>
            ) : (
              <b>No paired result</b>
            ))}
        </div>
        {target && !delta && (
          <div role="status">
            {st?.unpairedReason ??
              (st?.pairedTaskIds
                ? "No tasks have matching samples, conditions and valid values across all setups."
                : "No task has a valid value for this metric in both selected setups.")}
          </div>
        )}
        {baseline && selected && jobs && (
          <SetupChanges jobs={jobs} columns={[baseline, selected]} />
        )}
        <span className="faint">
          {metric.description ?? metric.label} · Mean over valid trials (valid/total). Δ uses paired
          task differences with a 95% confidence interval when available. Saved report revisions are
          reviewed separately.
        </span>
      </div>
      <section className="card">
        <Pager
          range={range}
          label="Task"
          jump={(page) => setQuery({ page: page > 1 ? String(page) : null }, { replace: false })}
        />
        <section
          {...scroll}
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
                    <Link href={jobHref(x.jobId)}>{x.key}</Link>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={c.columns.length + 1}>No tasks match these filters.</td>
                </tr>
              )}
              {shown.slice(range.start, range.end).map((r) => {
                const vals = r.values[metric.name] ?? {};
                const present = Object.values(vals).filter((v): v is number => v !== null);
                const best =
                  comparable(r.task) && present.length > 1
                    ? present.reduce((a, b) => (better(a, b) ? a : b))
                    : null;
                return (
                  <tr key={r.task}>
                    <td className="mono">
                      {r.task}
                      {!comparable(r.task) && <div className="faint">Unpaired</div>}
                    </td>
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
                              metric={forJob(x.jobId)}
                              evaluation={v === null ? "unknown" : "valid"}
                              note={n}
                              href={`${jobHref(x.jobId)}&view=list&task=${encodeURIComponent(r.task)}&method=${encodeURIComponent(x.method)}`}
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
                    const own = forJob(x.jobId);
                    return (
                      <td key={x.key}>
                        <ScoreCell
                          value={s?.mean ?? null}
                          metric={own}
                          evaluation={s ? "valid" : "unknown"}
                          note={fmtCi(s, own) || undefined}
                          title={ciTitle(s, own)}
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
                        {d.tasks} paired ·{" "}
                        {!d.ci
                          ? "CI unavailable"
                          : v === 0
                            ? "not significant"
                            : v > 0
                              ? "better"
                              : "worse"}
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
      {!st?.unpairedReason && (
        <section className="card">
          <div className="card-h">
            {paired > 0 ? "Paired means" : "Individual means"}{" "}
            <span className="sub">
              {metric.label} · {paired > 0 ? `paired tasks (${paired})` : "different task sets"}
            </span>
          </div>
          <div className="card-b">
            <CiBars
              metric={metric}
              rows={c.columns.map((x) => ({
                key: x.key,
                label: x.key,
                href: jobHref(x.jobId),
                s: (paired > 0 ? col(x.key)?.paired : col(x.key)?.all) ?? null,
              }))}
            />
          </div>
        </section>
      )}
    </>
  );
});

function SetupChanges({
  jobs,
  columns,
}: {
  jobs: BenchJob[];
  columns: [BenchCompare["columns"][number], BenchCompare["columns"][number]];
}) {
  const fields = (column: BenchCompare["columns"][number]) => {
    const job = jobs.find((item) => item.id === column.jobId);
    const method = job?.spec.methods.find((item) => item.name === column.method);
    if (!method || !job) return;
    const revision = job.revisions[method.name];
    const basis = revision?.basis;
    return {
      Agent: method.agent,
      Model: basis?.model ?? method.model,
      "Reasoning effort": basis?.effort ?? method.effort,
      CLI: basis?.cliVersion,
      Policy: method.policyRef,
      "Bundle digest": basis?.bundleDigest,
      Revision: revision?.revision,
      "Identity digest": revision?.identity?.digest,
    };
  };
  const left = fields(columns[0]),
    right = fields(columns[1]);
  if (!left || !right) return null;
  const keys = (Object.keys(left) as (keyof typeof left)[]).filter(
    (key) => left[key] !== right[key],
  );
  if (!keys.length) return null;
  return (
    <details>
      <summary>
        Setup differences ({keys.length}) · {keys.join(", ")}
      </summary>
      <dl className="bench-condition-list">
        {keys.map((key) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>
              {left[key] ?? "Not recorded"} → {right[key] ?? "Not recorded"}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}
