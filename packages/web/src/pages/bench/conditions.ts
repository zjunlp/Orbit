import { comparisonMetric, pairedDiff } from "@zjunlp/orbit/metrics";
import type { BenchCompare, BenchJob, Trial } from "../../lib/api.ts";

export const MAX_COMPARE_JOBS = 40;
export function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableValue(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

export function jobConditions(job: BenchJob): Record<string, string> {
  return {
    Benchmark: job.spec.benchmark,
    ...job.capabilities?.conditions,
    "Source revision": job.source
      ? `${job.source.commit}${job.source.dirty ? " (modified checkout)" : ""}`
      : "Not recorded",
    "Environment settings": job.benchmarkSnapshot
      ? stableValue(job.benchmarkSnapshot.config)
      : "Not recorded",
    Adapter: job.benchmarkSnapshot?.adapter ?? "Not recorded",
    "Environment variables": job.benchmarkSnapshot
      ? stableValue(job.benchmarkSnapshot.env)
      : "Not recorded",
    "Verifier variable names": job.benchmarkSnapshot
      ? [...job.benchmarkSnapshot.passEnv].sort().join(", ")
      : "Not recorded",
    "Task set": [...job.spec.tasks].sort().join(", "),
    ...(job.spec.samplePlan
      ? { "Sample plan": job.spec.samplePlan.digest }
      : { Repetitions: String(job.spec.seeds) }),
    "Timeout override": job.spec.timeoutMin ? `${job.spec.timeoutMin} min` : "Environment default",
    "Resource overrides": job.resources ? stableValue(job.resources) : "Environment default",
    Options: stableValue(job.spec.options),
  };
}

export function conditionDifferences(jobs: BenchJob[]): string[] {
  const values = jobs.map(jobConditions);
  const keys = [...new Set(values.flatMap((v) => Object.keys(v)))];
  return keys.filter((key) => new Set(values.map((v) => v[key] ?? "Not recorded")).size > 1);
}

export function unfinishedTask(t: Trial, job: BenchJob): boolean {
  return (
    job.capabilities?.scoreKind === "binary" &&
    t.outcome?.evaluation === "valid" &&
    t.outcome.score === 0
  );
}

export function matchesTrial(t: Trial, job: BenchJob, filter: string): boolean {
  if (filter === "unfinished") return unfinishedTask(t, job);
  if (filter === "issues")
    return Boolean(t.outcome && (t.outcome.evaluation !== "valid" || t.outcome.issues.length > 0));
  if (filter === "active") return t.state !== "done";
  return true;
}

/** Per-task change; tasks the daemon did not pair (different samples or conditions) are unavailable. */
export function comparisonChange(
  base: number | null | undefined,
  value: number | null | undefined,
  higherIsBetter: boolean,
  paired = true,
): string {
  if (!paired || base == null || value == null) return "unavailable";
  if (base === value) return "unchanged";
  return value > base === higherIsBetter ? "improved" : "regressed";
}

/** Rows matching a change filter between the baseline and target columns. */
export function changedRows(
  c: BenchCompare,
  metric: { name: string; higherIsBetter: boolean },
  base: string | undefined,
  target: string | undefined,
  change: string,
): BenchCompare["rows"] {
  if (change === "all" || !base || !target) return c.rows;
  const ids = c.stats[metric.name]?.pairedTaskIds;
  const pairedIds = ids && new Set(ids);
  return c.rows.filter(
    (row) =>
      comparisonChange(
        row.values[metric.name]?.[base],
        row.values[metric.name]?.[target],
        metric.higherIsBetter,
        !pairedIds || pairedIds.has(row.task),
      ) === change,
  );
}

type Column = BenchCompare["columns"][number];

// Display keys can change when an evaluation with the same name leaves the comparison.
export function comparisonPair(columns: Column[], query: URLSearchParams) {
  const resolve = (side: "baseline" | "target") => {
    const key = query.get(side);
    if (key) return columns.find((column) => column.key === key);
    const id = query.get(`${side}Job`);
    const method = query.get(`${side}Method`);
    if (id === null && method === null) return null;
    return columns.find((column) => column.jobId === id && column.method === method);
  };
  const baseline = resolve("baseline");
  const target = resolve("target");
  if (baseline === undefined || target === undefined || (baseline && baseline === target)) {
    return null;
  }
  return availablePair(columns, baseline, target);
}

export function availablePair(columns: Column[], baseline?: Column | null, target?: Column | null) {
  const first =
    baseline && columns.includes(baseline)
      ? baseline
      : (columns.find((column) => column !== target) ?? columns[0]);
  const second =
    target && columns.includes(target) && target !== first
      ? target
      : columns.find((column) => column !== first);
  return { baseline: first, target: second };
}

export function pairQuery(baseline?: Column, target?: Column) {
  return {
    baseline: null,
    target: null,
    baselineJob: baseline?.jobId ?? null,
    baselineMethod: baseline?.method ?? null,
    targetJob: target?.jobId ?? null,
    targetMethod: target?.method ?? null,
    ...(!target && { change: null }),
    page: null,
  };
}

export function withBaseline(
  comparison: BenchCompare,
  baseline: string,
  jobs = comparison.jobs,
): BenchCompare {
  const selected = comparison.columns.find((c) => c.key === baseline);
  const columns =
    selected && comparison.columns[0]?.key !== baseline
      ? [selected, ...comparison.columns.filter((c) => c.key !== baseline)]
      : comparison.columns;
  const rebase = columns !== comparison.columns;
  let changed = rebase;
  const stats = { ...comparison.stats };
  for (const metric of comparison.metrics) {
    const previous = comparison.stats[metric.name];
    if (!previous || previous.unpairedReason) continue;
    // Older daemons could pair metrics even when their units or directions differ.
    const { mismatch } = comparisonMetric(jobs, metric, columns);
    if (!rebase && !mismatch) continue;
    changed = true;
    const pairedIds = previous.pairedTaskIds && new Set(previous.pairedTaskIds);
    const means = (key: string) => {
      const values = new Map<string, { mean: number }>();
      for (const row of comparison.rows) {
        const value = row.values[metric.name]?.[key];
        if (value != null && (!pairedIds || pairedIds.has(row.task))) {
          values.set(row.task, { mean: value });
        }
      }
      return values;
    };
    const base = mismatch ? null : means(baseline);
    stats[metric.name] = {
      ...previous,
      ...(mismatch && { unpairedReason: mismatch, pairedTaskIds: [], pairedTasks: 0 }),
      columns: Object.fromEntries(
        columns.map((column) => [
          column.key,
          {
            all: previous.columns[column.key]?.all ?? null,
            paired: mismatch ? null : (previous.columns[column.key]?.paired ?? null),
            diff: !base || column.key === baseline ? null : pairedDiff(base, means(column.key)),
          },
        ]),
      ),
    };
  }
  return changed ? { ...comparison, columns, stats } : comparison;
}
