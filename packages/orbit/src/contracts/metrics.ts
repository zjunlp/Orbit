// Metric values, aggregation and resource-measurement evidence shared by daemon, CLI and Web.
// No runtime imports, so the Web bundle can use it
// at runtime (`@zjunlp/orbit/metrics`); the zod schema `MetricSpec` in index.ts has the same shape.
//
// Every metric is a mean: per task over its valid seeds first, then over tasks. Standard errors are
// clustered by task (the seeds of a task are not independent samples), and comparisons use paired
// per-task differences, following the usual practice of model evaluation reports.

import type {
  BenchCompare,
  BenchDeleteJobInput,
  Outcome,
  ReportEntry,
  Trial,
  TrialVerification,
} from "./bench.ts";
import type { Run, RunTokens, RunUsage, TokenUsage } from "./runs.ts";

/** Older checkpoints only recorded wall time. An absent limit leaves the budget open. */
export function checkpointRemainingMin(run: Run): number | undefined {
  const elapsed =
    run.checkpoint?.executionMin ??
    (run.startedAt && run.endedAt
      ? Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 60_000
      : 0);
  return run.spec.timeoutMin === undefined ? undefined : run.spec.timeoutMin - elapsed;
}

/** Every referenced execution and scoring, including retained batch retry attempts. */
export function trialRunIds(t: Trial): string[] {
  return [
    t.solveRunId,
    t.verifyRunId,
    ...t.history.map((h) => h.verifyRunId),
    ...(t.priorAttempts ?? []).flatMap((attempt) => [
      attempt.solveRunId,
      attempt.verifyRunId,
      ...attempt.history.map((history) => history.verifyRunId),
    ]),
  ].filter((r): r is string => Boolean(r));
}

export function jobDeletionScope(trials: readonly Trial[]) {
  return { expectedRuns: [...new Set(trials.flatMap(trialRunIds))], expectedTrials: trials.length };
}

export function matchesJobDeletion(
  expected: BenchDeleteJobInput,
  runIds: ReadonlySet<string>,
  trialCount: number,
) {
  if (expected.expectedTrials !== undefined && expected.expectedTrials !== trialCount) return false;
  const confirmed = new Set(expected.expectedRuns);
  if (confirmed.size !== runIds.size) return false;
  for (const id of runIds) if (!confirmed.has(id)) return false;
  return true;
}

/** The scoring a report entry adopted and the attempt it belongs to, as the trial now records them. */
export interface AdoptedScoring {
  outcome: Outcome | null;
  /** One-based positions, as D3 numbers them. */
  attempt: number;
  scoring: number;
  verification?: TrialVerification;
  batch?: Trial["batch"];
  endedAt: string | null;
  source?: { jobId: string; trialId: string };
  /** The attempt is an earlier one than the trial's current attempt. */
  prior: boolean;
}

/**
 * Locate what a report entry adopted. Entries with D3's one-based `attempt` and `scoring` index
 * `priorAttempts` (then the trial itself) and that attempt's `history` (then its current scoring),
 * and their Run references must still agree. Older entries match by Run references. Undefined when
 * the trial no longer records it.
 */
export function adoptedScoring(
  trial: Trial,
  entry: Pick<ReportEntry, "attempt" | "scoring" | "solveRunId" | "verifyRunId">,
): AdoptedScoring | undefined {
  const attempts = [...(trial.priorAttempts ?? []), trial];
  const position =
    entry.attempt !== undefined
      ? entry.attempt - 1
      : [...attempts.keys()].reverse().find((k) => {
          const a = attempts[k];
          return (
            a?.solveRunId === entry.solveRunId &&
            (a.verifyRunId === entry.verifyRunId ||
              a.history.some((h) => h.verifyRunId === entry.verifyRunId))
          );
        });
  const attempt = position === undefined ? undefined : attempts[position];
  if (position === undefined || !attempt || attempt.solveRunId !== entry.solveRunId)
    return undefined;
  const scorings = [...attempt.history, attempt];
  const index =
    entry.scoring !== undefined
      ? entry.scoring - 1
      : attempt.verifyRunId === entry.verifyRunId
        ? scorings.length - 1
        : attempt.history.findIndex((h) => h.verifyRunId === entry.verifyRunId);
  const scoring = scorings[index];
  if (!scoring || scoring.verifyRunId !== entry.verifyRunId) return undefined;
  return {
    outcome: scoring.outcome,
    endedAt: "endedAt" in scoring ? scoring.endedAt : null,
    ...(attempt.batch ? { batch: attempt.batch } : {}),
    attempt: position + 1,
    scoring: index + 1,
    ...(attempt.verification ? { verification: attempt.verification } : {}),
    ...(attempt.source ? { source: attempt.source } : {}),
    prior: attempt !== trial,
  };
}

/** The cleanup a revision froze for the adopted Runs (`missing` reads as not confirmed). */
export const frozenCleanup = (e: Pick<ReportEntry, "cleanup">) =>
  e.cleanup === undefined ? undefined : e.cleanup === "missing" ? "failed" : e.cleanup;

/** Resource readings are independent; historical CPU intervals can establish a RAM observation. */
export function resourceReadings(usage: RunUsage | null | undefined) {
  return {
    memory: Boolean(
      usage &&
        (usage.memorySamples === undefined
          ? usage.peakMemGB > 0 || usage.samples > 0
          : usage.memorySamples > 0),
    ),
    cpu: (usage?.samples ?? 0) > 0,
    gpu: Boolean(
      usage &&
        (usage.gpuSamples === undefined
          ? usage.peakGpuMemGB !== null || usage.peakGpuMemPerCardGB != null
          : usage.gpuSamples > 0),
    ),
  };
}

export interface MetricDef {
  name: string;
  label: string;
  description?: string;
  /** Display only, e.g. `%`, `pts`, `$`, `s`. */
  unit?: string;
  /** Natural bounds, for the heat colour of cells and the scale of bars. */
  range?: [number, number];
  higherIsBetter: boolean;
  primary: boolean;
  /** A reference value (paper result, human baseline) drawn next to results. */
  reference?: number;
}

/** Earlier reports only recorded the scored and missing counts. */
export function formatOfficialCoverage(
  value: { samples: number; missing: number; planned?: number; excluded?: number },
  planned: number,
): string {
  const total = value.planned ?? planned;
  const excluded = value.excluded ?? total - value.samples - value.missing;
  return [
    `${value.samples}/${total} scored`,
    ...(value.missing ? [`${value.missing} missing`] : []),
    ...(excluded > 0 ? [`${excluded} excluded`] : []),
    ...(value.samples < total ? ["partial"] : []),
  ].join(", ");
}

/** What a trial contributes: an outcome's score and its adapter metrics. */
export interface MetricSource {
  score: number | null;
  maxScore: number;
  metrics?: Record<string, number>;
}

export interface MetricStat {
  mean: number;
  /** Standard error clustered by task; null with fewer than two tasks. */
  se: number | null;
  /** 95% confidence interval (normal approximation); null without `se`. */
  ci: [number, number] | null;
  tasks: number;
  trials: number;
}

/** Built-in metric of every benchmark: the score as a percent of its maximum. */
export const SCORE = "score";
export const SCORE_METRIC: MetricDef = {
  name: SCORE,
  label: "Score",
  unit: "%",
  range: [0, 100],
  higherIsBetter: true,
  primary: true,
};

const Z95 = 1.959964;

/**
 * The metrics of a job from what its adapter declared: `score` first (a declaration named `score`
 * may change its label, description, unit, reference and whether it is primary, not its value or
 * range), then the rest in declared order. Exactly one is primary: the first declared primary, else
 * `score`. Idempotent.
 */
export function resolveMetrics(declared: readonly MetricDef[]): MetricDef[] {
  const own = declared.find((m) => m.name === SCORE);
  const score: MetricDef = {
    ...SCORE_METRIC,
    ...(own
      ? {
          label: own.label,
          description: own.description,
          unit: own.unit,
          reference: own.reference,
        }
      : {}),
    range: SCORE_METRIC.range,
    higherIsBetter: true,
  };
  const all = [score, ...declared.filter((m) => m.name !== SCORE)];
  const primary = declared.find((m) => m.primary)?.name ?? SCORE;
  return all.map((m) => ({ ...m, primary: m.name === primary }));
}

export const primaryMetric = (ms: readonly MetricDef[]): MetricDef =>
  ms.find((m) => m.primary) ?? ms[0] ?? SCORE_METRIC;

/** The shared name selects a metric. Individual values retain each job's own scale. */
export function comparisonMetric(
  jobs: BenchCompare["jobs"],
  metric: MetricDef,
  columns: readonly { jobId: string }[],
) {
  const byJob = new Map<string, MetricDef>();
  const first = jobs?.[0];
  let mismatch: string | undefined;
  for (const job of jobs ?? []) {
    if (first && job.id !== first.id) {
      if (
        job.benchmarkContentIssue ||
        first.benchmarkContentIssue ||
        job.benchmarkContent?.digest !== first.benchmarkContent?.digest
      )
        mismatch ??= "Benchmark content differs or could not be verified.";
      else if (!job.benchmarkContent && job.spec.benchmark !== first.spec.benchmark)
        mismatch ??= "Different benchmarks have no shared content digest.";
    }
    const own = resolveMetrics(job.metrics).find((m) => m.name === metric.name);
    if (!own) continue;
    byJob.set(job.id, own);
    if ((own.unit ?? "") !== (metric.unit ?? "")) mismatch = "Metric units differ across jobs.";
    else if (own.higherIsBetter !== metric.higherIsBetter)
      mismatch ??= "Metric directions differ across jobs.";
  }
  // A legacy response can lack the definitions of one or more jobs.
  const ids = new Set(columns.map((c) => c.jobId));
  if (ids.size > 1 && [...ids].some((id) => !byJob.has(id))) {
    mismatch ??= "Missing evaluation metadata. Reload the comparison or update the daemon.";
    const raw: MetricDef = { ...metric, unit: undefined, range: undefined, reference: undefined };
    return { forJob: (id: string) => byJob.get(id) ?? raw, mismatch };
  }
  return { forJob: (id: string) => byJob.get(id) ?? metric, mismatch };
}

/** A trial's value of a metric; null when the trial has none. */
export function metricValue(o: MetricSource | null | undefined, name: string): number | null {
  if (!o) return null;
  if (name === SCORE)
    return o.score === null || o.maxScore <= 0 ? null : (100 * o.score) / o.maxScore;
  const v = o.metrics?.[name];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const avg = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function stat(means: readonly number[], trials: number): MetricStat | null {
  if (means.length === 0) return null;
  const mean = avg(means);
  const n = means.length;
  const se = n < 2 ? null : Math.sqrt(means.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1) / n);
  return {
    mean,
    se,
    ci: se === null ? null : [mean - Z95 * se, mean + Z95 * se],
    tasks: n,
    trials,
  };
}

/** Means over valid trials or the already selected metric in a report. */
export function taskMeans(
  trials: readonly { task: string; outcome: MetricSource | null }[] | readonly ReportEntry[],
  name: string,
): Map<string, { mean: number; n: number }> {
  const by = new Map<string, { mean: number; n: number }>();
  for (const t of trials) {
    const v =
      "outcome" in t ? metricValue(t.outcome, name) : t.evaluation === "valid" ? t.value : null;
    if (v === null) continue;
    let row = by.get(t.task);
    if (!row) {
      row = { mean: 0, n: 0 };
      by.set(t.task, row);
    }
    row.mean += v;
    row.n++;
  }
  for (const row of by.values()) row.mean /= row.n;
  return by;
}

/** Mean over tasks of per-task means, restricted to `only` when given. */
export function aggregate(
  means: Map<string, { mean: number; n: number }>,
  only?: ReadonlySet<string>,
): MetricStat | null {
  const values: number[] = [];
  let trials = 0;
  for (const [task, row] of means) {
    if (only && !only.has(task)) continue;
    values.push(row.mean);
    trials += row.n;
  }
  return stat(values, trials);
}

/** Mean paired difference `b − a` over the tasks both have, with its clustered SE and CI. */
export function pairedDiff(
  a: Map<string, { mean: number }>,
  b: Map<string, { mean: number }>,
  only?: ReadonlySet<string>,
): MetricStat | null {
  const ds: number[] = [];
  for (const [task, x] of a) {
    if (only && !only.has(task)) continue;
    const y = b.get(task);
    if (y) ds.push(y.mean - x.mean);
  }
  return stat(ds, ds.length);
}

/** Whether a difference is better (1), worse (-1) or not distinguishable from zero (0) at 95%. */
export function verdict(d: MetricStat | null, m: MetricDef): -1 | 0 | 1 {
  if (!d?.ci || (d.ci[0] <= 0 && d.ci[1] >= 0)) return 0;
  return d.mean > 0 === m.higherIsBetter ? 1 : -1;
}

/** Position of a value in the metric's range, 0 (worst) … 1 (best); null without a range. */
export function goodness(v: number | null, m: MetricDef): number | null {
  if (v === null || !m.range) return null;
  const [lo, hi] = m.range;
  if (hi <= lo) return null;
  const f = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  return m.higherIsBetter ? f : 1 - f;
}

/** A number with about three significant digits (never exponent notation for usual magnitudes). */
export function fmtNumber(v: number): string {
  const a = Math.abs(v);
  const d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return Number(v.toFixed(d)).toString();
}

/** `72.5%`, `48.3 pts`, `$1.24`; signed `%` values are points (`+3.2 pt`); `—` for no value. */
export function fmtMetric(v: number | null | undefined, m: MetricDef, signed = false): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  const sign = signed && v > 0 ? "+" : "";
  const n = m.unit === "%" ? v.toFixed(1) : fmtNumber(v);
  if (!m.unit) return `${sign}${n}`;
  // A difference of two percentages is in percentage points.
  if (m.unit === "%") return signed ? `${sign}${n} pt` : `${n}%`;
  if (m.unit === "$") return `${sign}$${n}`;
  return `${sign}${n} ${m.unit}`;
}

/** Half width of the 95% CI, e.g. `±3.2`; empty without one. */
export function fmtCi(s: MetricStat | null | undefined, m: MetricDef): string {
  if (!s?.ci) return "";
  const h = (s.ci[1] - s.ci[0]) / 2;
  return `±${m.unit === "%" ? h.toFixed(1) : fmtNumber(h)}`;
}

export function formatTokens(tokens: RunTokens | null | undefined, compact = false): string {
  if (!tokens) return "Not recorded";
  const n = (value: number | null) => (value === null ? "not recorded" : String(value));
  const parts = [
    `input ${n(tokens.input)}`,
    `output ${n(tokens.output)}`,
    `${n(tokens.calls)} calls`,
  ];
  if (!compact)
    parts.push(
      `cached input ${n(tokens.cachedInput)}`,
      `cache write ${n(tokens.cacheWrite)}`,
      `reasoning ${n(tokens.reasoning)}`,
    );
  if (tokens.costUsd !== undefined) parts.push(`$${tokens.costUsd.toFixed(6)} reported`);
  return parts.join(" · ");
}

export function formatTokenUsage(usage: TokenUsage | undefined): string {
  return usage
    ? `${formatTokens(usage.tokens, true)} · ${usage.recordedRuns}/${usage.runs} runs recorded`
    : "Not recorded";
}
