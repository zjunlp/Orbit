import { pairedDiff } from "@zjunlp/orbit/metrics";
import type { BenchCompare, BenchJob, Trial } from "../../lib/api.ts";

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

/** History links select one method per job. Undefined means all columns, null means an invalid link. */
export function linkedMethods(ids: string[], query: URLSearchParams): string[] | undefined | null {
  const fields = ["baselineJob", "baselineMethod", "targetJob", "targetMethod"];
  if (!fields.some((field) => query.has(field))) return undefined;
  if (ids.length !== 2 || ["jobs", ...fields].some((field) => query.getAll(field).length !== 1))
    return null;
  const byJob = new Map([
    [query.get("baselineJob"), query.get("baselineMethod")],
    [query.get("targetJob"), query.get("targetMethod")],
  ]);
  const [first, second] = ids.map((id) => byJob.get(id));
  return first && second ? [first, second] : null;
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

export function withBaseline(comparison: BenchCompare, baseline: string): BenchCompare {
  const selected = comparison.columns.find((c) => c.key === baseline);
  if (!selected || comparison.columns[0]?.key === baseline) return comparison;
  const columns = [selected, ...comparison.columns.filter((c) => c.key !== baseline)];
  const stats = { ...comparison.stats };
  for (const metric of comparison.metrics) {
    const previous = comparison.stats[metric.name];
    if (!previous) continue;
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
    const base = means(baseline);
    stats[metric.name] = {
      ...previous,
      columns: Object.fromEntries(
        columns.map((column) => [
          column.key,
          {
            all: previous.columns[column.key]?.all ?? null,
            paired: previous.columns[column.key]?.paired ?? null,
            diff: column.key === baseline ? null : pairedDiff(base, means(column.key)),
          },
        ]),
      ),
    };
  }
  return { ...comparison, columns, stats };
}
