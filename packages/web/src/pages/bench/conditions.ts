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
  const pairedIds = c.stats[metric.name]?.pairedTaskIds;
  return c.rows.filter(
    (row) =>
      change === "all" ||
      comparisonChange(
        base ? row.values[metric.name]?.[base] : null,
        target ? row.values[metric.name]?.[target] : null,
        metric.higherIsBetter,
        !pairedIds || pairedIds.includes(row.task),
      ) === change,
  );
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
    const means = (key: string) =>
      new Map(
        comparison.rows.flatMap((row) => {
          const value = row.values[metric.name]?.[key];
          return value == null ||
            (previous.pairedTaskIds && !previous.pairedTaskIds.includes(row.task))
            ? []
            : [[row.task, { mean: value }] as const];
        }),
      );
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
