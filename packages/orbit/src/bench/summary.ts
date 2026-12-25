import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  BenchCompare,
  BenchJob,
  BenchReport,
  MethodSummary,
  MetricSpec,
  OfficialRule,
  OfficialValue,
  Outcome,
  ReportEntry,
  ReportVerdict,
  Run,
  Trial,
} from "../contracts/index.ts";
import {
  isTerminal,
  planRank,
  sampleIdentity,
  sampleKey,
  sampleOrder,
} from "../contracts/index.ts";
import {
  aggregate,
  comparisonMetric,
  metricValue,
  pairedDiff,
  primaryMetric,
  resolveMetrics,
  taskMeans,
} from "../contracts/metrics.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { tokenUsage } from "../sessions/tokens.ts";
import { splitBatches } from "./batches.ts";
import { solveRuns } from "./usage.ts";

export const isValid = (t: Trial) => t.outcome?.evaluation === "valid";

/** Version of the report computation; recorded in every report. */
export const REPORT_AGGREGATOR = "orbit-report/1";

type PlanConditions = Pick<BenchJob, "spec"> &
  Partial<
    Pick<
      BenchJob,
      | "benchmarkSnapshot"
      | "benchmarkContent"
      | "id"
      | "benchmarkContentIssue"
      | "capabilities"
      | "source"
      | "resources"
      | "official"
    >
  >;

/** Effective submitted overrides; the job timeout takes precedence over the task timeout. */
export function executionBudget(
  job: Pick<BenchJob, "spec"> & Partial<Pick<BenchJob, "resources">>,
  task: string,
) {
  const override = job.resources?.[task];
  return {
    task,
    cpus: override?.cpus ?? null,
    memGB: override?.memGB ?? null,
    gpus: override?.gpus ?? null,
    gpuMemGB: override?.gpuMemGB ?? null,
    ...(override?.gpuReservationGB !== undefined
      ? { gpuReservationGB: override.gpuReservationGB }
      : {}),
    timeoutMin: job.spec.timeoutMin ?? override?.timeoutMin ?? null,
  };
}

/** Preserve legacy plan digests. A failed review cannot identify a shared dataset version. */
export function contentCondition(job: PlanConditions) {
  if (job.benchmarkContentIssue) return { unreviewedJob: job.id };
  return job.benchmarkContent ? { benchmarkContentDigest: job.benchmarkContent.digest } : {};
}

/** Frozen execution conditions, excluding registration metadata and resource-file locations. */
export function evaluationConditions(job: PlanConditions, tasks: string[]) {
  const snapshot = job.benchmarkSnapshot;
  return {
    benchmark: snapshot
      ? {
          adapter: snapshot.adapter,
          path: snapshot.path,
          config: snapshot.config,
          env: snapshot.env,
          passEnv: [...snapshot.passEnv].sort(),
        }
      : null,
    ...contentCondition(job),
    source: job.source ?? null,
    contract: job.capabilities?.embodied ?? null,
    conditions: job.capabilities?.conditions ?? {},
    scoreKind: job.capabilities?.scoreKind ?? null,
    official: job.official ?? null,
    options: job.spec.options,
    ...(job.spec.taskPrompts ? { taskPrompts: job.spec.taskPrompts } : {}),
    ...(job.spec.batchSize
      ? {
          batchSize: job.spec.batchSize,
          orderedSamples: job.spec.samplePlan?.digest,
          batchBudgets: job.spec.samplePlan?.items.map((item) => executionBudget(job, item.taskId)),
          // The partition itself: one shared model service vs. separate launches changes the random stream.
          batchSizes: splitBatches(
            job,
            job.spec.samplePlan?.items ?? [],
            (item) => item.taskId,
          ).map((group) => group.length),
        }
      : {}),
    budgets: [...tasks].sort().map((task) => executionBudget(job, task)),
  };
}

/**
 * Digest of a job's planned samples: benchmark, tasks, seeds and methods (name + agent). Appending
 * tasks or seeds yields a new digest, i.e. a new plan version.
 */
export function planDigest(
  job: PlanConditions & Partial<Pick<BenchJob, "resolvedBindings">>,
): string {
  const s = job.spec;
  if (s.samplePlan) {
    const plan = {
      version: 3,
      benchmark: s.benchmark,
      conditions: evaluationConditions(job, s.tasks),
      samplePlan: s.samplePlan.digest,
      methods: [...s.methods].sort((a, b) => a.name.localeCompare(b.name)),
      resolvedBindings: job.resolvedBindings,
    };
    return contentDigest(plan);
  }
  const plan = {
    benchmark: s.benchmark,
    ...contentCondition(job),
    tasks: [...s.tasks].sort(),
    seeds: s.seeds,
    methods: s.methods.map((m) => [m.name, m.agent]).sort(),
    options: Object.entries(s.options).sort(),
    ...(s.taskPrompts ? { taskPrompts: contentDigest(s.taskPrompts) } : {}),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(plan)).digest("hex")}`;
}

export { sampleKey };

export function reportVerdict(o: Outcome): ReportVerdict {
  return {
    execution: o.execution,
    score: o.score,
    maxScore: o.maxScore,
    ...(o.metrics && Object.keys(o.metrics).length ? { metrics: { ...o.metrics } } : {}),
    ...(o.review ? { review: contentDigest(o.review) } : {}),
  };
}

type MetricEntry = Pick<ReportEntry, "task" | "evaluation" | "value">;

function metricEntry(t: Trial, metric: string): MetricEntry {
  return {
    task: t.task,
    evaluation: t.outcome?.evaluation ?? "pending",
    value: t.outcome ? metricValue(t.outcome, metric) : null,
  };
}

/** Only the adopted solve and verify gate publication. Costs can include other attempts. */
function adoptedCleanup(t: Trial, getRun: (id: string) => Run | null): ReportEntry["cleanup"] {
  let status: ReportEntry["cleanup"] = "done";
  for (const id of [t.solveRunId, t.verifyRunId]) {
    if (!id) continue;
    const run = getRun(id);
    if (!run) status = "missing";
    else if (!isTerminal(run.state) || run.cleanup === "pending") return "pending";
    else if (run.cleanup === "failed" && status !== "missing") status = "failed";
  }
  return status;
}

/**
 * The adopted solve's saved trajectory version when the revision is written: null without one,
 * absent for a Run summarized before digests existed. Not part of result equality.
 */
function solveTrajectory(run: Run | null): Pick<ReportEntry, "trajectory"> {
  if (!run?.trajectory) return { trajectory: null };
  return run.trajectory.digest ? { trajectory: run.trajectory.digest } : {};
}

/** One trial as a report entry; `value` is the given metric. */
function entry(t: Trial, metric: string, getRun?: (id: string) => Run | null): ReportEntry {
  return {
    trial: t.id,
    sample: sampleKey(t),
    ...metricEntry(t, metric),
    ...sampleIdentity(t),
    attempt: (t.priorAttempts?.length ?? 0) + 1,
    scoring: t.history.length + 1,
    ...(t.outcome && { verdict: reportVerdict(t.outcome) }),
    ...(t.outcome?.environmentDigests && { environmentDigests: [...t.outcome.environmentDigests] }),
    solveRunId: t.solveRunId,
    verifyRunId: t.verifyRunId,
    ...(t.batch
      ? {
          batch: {
            id: t.batch.plan.id,
            attemptId: t.batch.plan.attemptId,
            planDigest: t.batch.plan.digest,
            episodeId: t.batch.plan.members[t.batch.index]?.episodeId as string,
            index: t.batch.index,
            size: t.batch.plan.members.length,
          },
        }
      : {}),
    ...(t.outcome?.failure ? { failure: t.outcome.failure } : {}),
    ...(getRun && {
      cleanup: adoptedCleanup(t, getRun),
      tokens: structuredClone(t.solveRunId ? (getRun(t.solveRunId)?.tokens ?? null) : null),
      ...solveTrajectory(t.solveRunId ? getRun(t.solveRunId) : null),
      ...(t.solveRunId && { feedback: getRun(t.solveRunId)?.feedback }),
    }),
  };
}

/**
 * A method's value under the benchmark's own rule (design §7.3). Pending, cancelled and lost
 * samples are missing. Invalid ones are left out or count as `failValue`, as the rule says.
 * Valid ones without the metric are excluded. Either kind of omission makes the value partial.
 */
export function officialValue(
  entries: MetricEntry[],
  rule: OfficialRule,
  metric: string,
): OfficialValue {
  const used: { task: string; v: number }[] = [];
  let missing = 0;
  for (const e of entries) {
    if (e.evaluation === "pending" || e.evaluation === "unknown") missing++;
    else if (e.evaluation === "invalid") {
      if (rule.errors === "fail") used.push({ task: e.task, v: rule.failValue });
    } else if (e.value !== null) used.push({ task: e.task, v: e.value });
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  let value: number | null;
  if (rule.unit === "sample") value = mean(used.map((u) => u.v));
  else {
    const by = new Map<string, number[]>();
    for (const u of used) by.set(u.task, [...(by.get(u.task) ?? []), u.v]);
    value = mean([...by.values()].map((xs) => mean(xs) as number));
  }
  const planned = entries.length;
  const samples = used.length;
  return {
    metric,
    value,
    samples,
    planned,
    excluded: planned - samples - missing,
    missing,
    partial: samples < planned,
  };
}

/** The metric a job's official rule is about: the rule's own, else the job's primary metric. */
export const officialMetric = (rule: OfficialRule, metrics: MetricSpec[]) =>
  rule.metric ?? primaryMetric(resolveMetrics(metrics)).name;

/** Per method: trial counts and every metric over its valid trials (per task first, then tasks). */
export function summarize(
  methods: string[],
  trials: Trial[],
  metrics: MetricSpec[] = [],
  official?: OfficialRule,
): MethodSummary[] {
  const specs = resolveMetrics(metrics);
  return methods.map((method) => {
    const ts = trials.filter((t) => t.method === method);
    const done = ts.filter((t) => t.outcome);
    const count = (e: Outcome["evaluation"]) =>
      done.filter((t) => t.outcome?.evaluation === e).length;
    const valid = done.filter(isValid);
    return {
      method,
      trials: ts.length,
      valid: valid.length,
      invalid: count("invalid"),
      unknown: count("unknown"),
      pending: ts.length - done.length,
      metrics: Object.fromEntries(specs.map((m) => [m.name, aggregate(taskMeans(valid, m.name))])),
      ...(official
        ? {
            official: officialValue(
              ts.map((t) => metricEntry(t, officialMetric(official, metrics))),
              official,
              officialMetric(official, metrics),
            ),
          }
        : {}),
    };
  });
}

/**
 * A report of a job's current results (design §7.3): per method, every planned sample with the
 * attempt used, counts, failures, Orbit's valid-only view of the primary metric and the official
 * value. Pure; the caller assigns the revision and stores it.
 */
export function buildReport(
  job: BenchJob,
  trials: Trial[],
  reason: BenchReport["reason"],
  revision: number,
  at: string,
  getRun?: (id: string) => Run | null,
): BenchReport {
  const metric = primaryMetric(resolveMetrics(job.metrics)).name;
  const rule = job.official ?? null;
  const rank = planRank(job.spec.samplePlan);
  const runs = new Map<string, Run | null>();
  const lookup =
    getRun &&
    ((id: string) => {
      if (!runs.has(id)) runs.set(id, getRun(id));
      return runs.get(id) ?? null;
    });
  const report: BenchReport = {
    jobId: job.id,
    revision,
    createdAt: at,
    reason,
    planDigest: planDigest(job),
    aggregator: job.spec.samplePlan ? "orbit-report/2" : REPORT_AGGREGATOR,
    metric,
    official: rule,
    methods: job.spec.methods.map(({ name }) => {
      const ts = trials
        .filter((t) => t.method === name)
        .sort((a, b) => a.task.localeCompare(b.task) || sampleOrder(a, b, rank));
      const entries = ts.map((t) => entry(t, metric, lookup));
      const count = (e: ReportEntry["evaluation"]) =>
        entries.filter((x) => x.evaluation === e).length;
      const failures: Record<string, number> = {};
      for (const e of entries) if (e.failure) failures[e.failure] = (failures[e.failure] ?? 0) + 1;
      const officialEntries = rule
        ? ts.map((t) => metricEntry(t, officialMetric(rule, job.metrics)))
        : [];
      return {
        method: name,
        planned: entries.length,
        completed: entries.length - count("pending"),
        valid: count("valid"),
        invalid: count("invalid"),
        unknown: count("unknown"),
        missing: count("pending") + count("unknown"),
        failures,
        orbit: aggregate(taskMeans(ts.filter(isValid), metric)),
        official: rule
          ? officialValue(officialEntries, rule, officialMetric(rule, job.metrics))
          : null,
        entries,
        ...(lookup && {
          tokenUsage: tokenUsage(solveRuns(ts, lookup)),
          costs: reportCosts(job, ts, lookup),
        }),
      };
    }),
  };
  if (lookup)
    report.deliverable = report.methods.every((m) => m.entries.every((e) => e.cleanup === "done"));
  return report;
}

/** Freeze every solve attempt, including missing records, and deduplicate shared batch Runs. */
function reportCosts(
  job: BenchJob,
  trials: Trial[],
  getRun: (id: string) => Run | null,
): NonNullable<BenchReport["methods"][number]["costs"]> {
  const owners = new Map<string, { tasks: Set<string>; complete: boolean }>();
  const byTrial = new Map(trials.map((t) => [t.id, t.task]));
  const bySample = new Map(job.spec.samplePlan?.items.map((s) => [s.sampleId, s.taskId]));
  for (const trial of trials)
    for (const attempt of [trial, ...(trial.priorAttempts ?? [])]) {
      const id = attempt.solveRunId;
      if (!id) continue;
      const own = owners.get(id) ?? { tasks: new Set<string>(), complete: true };
      own.tasks.add(trial.task);
      for (const member of attempt.batch?.plan.members ?? []) {
        const task = bySample.get(member.sampleRef) ?? byTrial.get(member.trialId);
        if (task) own.tasks.add(task);
        else own.complete = false;
      }
      owners.set(id, own);
    }
  return [...owners]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, own]) => {
      const run = getRun(id);
      return {
        run: id,
        tasks: [...own.tasks].sort(),
        complete: own.complete,
        ...reportRunCost(run),
      };
    });
}

/** Saved solve interval and usage, also usable for explicit post-cleanup cost snapshots. */
export function reportRunCost(run: Run | null) {
  const start = run?.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  const end = run?.endedAt ? Date.parse(run.endedAt) : Number.NaN;
  const wallSeconds =
    run &&
    isTerminal(run.state) &&
    run.cleanup === "done" &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end >= start
      ? (end - start) / 1000
      : null;
  return { wallSeconds, tokens: run?.tokens ? { ...run.tokens } : null };
}

/** Legacy reports may lack adoption counters, a frozen verdict or cleanup status. */
function sameEntry(a: ReportEntry, b: ReportEntry): boolean {
  return (
    a.trial === b.trial &&
    a.task === b.task &&
    a.sample === b.sample &&
    a.seed === b.seed &&
    a.sampleRef === b.sampleRef &&
    a.solveRunId === b.solveRunId &&
    a.verifyRunId === b.verifyRunId &&
    isDeepStrictEqual(a.batch, b.batch) &&
    a.evaluation === b.evaluation &&
    a.failure === b.failure &&
    a.value === b.value &&
    (a.cleanup ?? "done") === (b.cleanup ?? "done") &&
    (["attempt", "scoring", "verdict"] as const).every(
      (key) => a[key] === undefined || b[key] === undefined || isDeepStrictEqual(a[key], b[key]),
    )
  );
}

/** Compare adopted results, excluding costs and later evidence enrichment. */
export function sameResults(a: BenchReport, b: BenchReport): boolean {
  return (
    a.planDigest === b.planDigest &&
    a.aggregator === b.aggregator &&
    a.metric === b.metric &&
    isDeepStrictEqual(a.official, b.official) &&
    a.methods.length === b.methods.length &&
    a.methods.every((m, i) => {
      const other = b.methods[i];
      return (
        other?.method === m.method &&
        other.entries.length === m.entries.length &&
        m.entries.every((e, j) => sameEntry(e, other.entries[j] as ReportEntry))
      );
    })
  );
}

/** Metrics shared by all jobs, as the first job declares them; its primary stays primary. */
function sharedMetrics(jobs: BenchJob[]): MetricSpec[] {
  const [first, ...rest] = jobs.map((j) => resolveMetrics(j.metrics));
  const shared = (first ?? []).filter((m) => rest.every((ms) => ms.some((x) => x.name === m.name)));
  return resolveMetrics(shared);
}

export function tasksWithMatchingConditions(jobs: BenchJob[], tasks: string[]): Set<string> {
  if (jobs.some((job) => !job.spec.samplePlan)) return new Set();
  const [baseline, ...others] = jobs.map((job) => {
    const { budgets, ...shared } = evaluationConditions(job, tasks);
    return { budgets, shared };
  });
  if (!baseline || !others.every(({ shared }) => isDeepStrictEqual(shared, baseline.shared)))
    return new Set();
  // The budget lists use the same task order for every job.
  return new Set(
    baseline.budgets
      .filter((budget, i) => others.every(({ budgets }) => isDeepStrictEqual(budgets[i], budget)))
      .map(({ task }) => task),
  );
}

export function plannedSampleTasks(job: BenchJob) {
  const plan = job.spec.samplePlan;
  return plan && new Map(plan.items.map((item) => [item.sampleId, item.taskId]));
}

/** Only samples contributing to this metric. A null set marks ambiguous or incomplete identity. */
export function metricSamples(
  planned: ReadonlyMap<string, string> | undefined,
  entries: readonly (Trial | ReportEntry)[],
  metric: string,
) {
  const samples = new Map<string, Set<string> | null>();
  for (const row of entries) {
    const { task, evaluation, value } = "outcome" in row ? metricEntry(row, metric) : row;
    if (evaluation !== "valid" || value === null) continue;
    const key = sampleKey(row);
    const own = samples.get(task);
    if (own === null) continue;
    if (
      (planned ? !row.sampleRef || planned.get(row.sampleRef) !== task : row.seed === undefined) ||
      ("sample" in row && row.sample !== key) ||
      own?.has(key)
    ) {
      samples.set(task, null);
      continue;
    }
    if (own) own.add(key);
    else samples.set(task, new Set([key]));
  }
  return samples;
}

export function matchingSamples(task: string, columns: ReturnType<typeof metricSamples>[]) {
  const first = columns[0]?.get(task);
  return Boolean(first && columns.every((column) => isDeepStrictEqual(column.get(task), first)));
}

/**
 * Columns `<job>/<method>`, one row per task. Per metric, a cell is the mean over the task's valid
 * trials; column means are over all its tasks and over the tasks every column has (`paired`), and
 * `diff` is the paired difference to the first column, so methods are compared on the same tasks.
 */
export function compareJobs(
  jobs: { job: BenchJob; trials: Trial[] }[],
  getRun?: (id: string) => Run | null,
): BenchCompare {
  // Reserve IDs before using display names so a name cannot take another job's fallback.
  const ids = new Set(jobs.map(({ job }) => job.id));
  const keys = new Set<string>();
  const columns = jobs.flatMap(({ job, trials }) =>
    job.spec.methods.map((m) => {
      let key = jobs.length > 1 ? `${job.spec.name ?? job.id}/${m.name}` : m.name;
      if (keys.has(key) || (job.spec.name && job.spec.name !== job.id && ids.has(job.spec.name)))
        key = `${job.id}/${m.name}`;
      keys.add(key);
      const own = trials.filter((t) => t.method === m.name);
      return { key, jobId: job.id, method: m.name, trials: own, valid: own.filter(isValid) };
    }),
  );
  const comparedJobs = jobs.map(({ job }) => job);
  const metrics = sharedMetrics(comparedJobs);
  const tasks = [...new Set(jobs.flatMap(({ trials }) => trials.map((t) => t.task)))].sort();
  const means = Object.fromEntries(
    metrics.map((m) => [m.name, columns.map((c) => taskMeans(c.valid, m.name))]),
  );
  const rows = tasks.map((task) => ({
    task,
    counts: Object.fromEntries(
      columns.map((c) => {
        const ts = c.trials.filter((t) => t.task === task);
        return [c.key, ts.length ? `${ts.filter(isValid).length}/${ts.length}` : ""];
      }),
    ),
    values: Object.fromEntries(
      metrics.map((m) => [
        m.name,
        Object.fromEntries(
          columns.map((c, i) => [c.key, means[m.name]?.[i]?.get(task)?.mean ?? null]),
        ),
      ]),
    ),
  }));
  const plans = new Map(comparedJobs.map((job) => [job.id, plannedSampleTasks(job)]));
  const planned = comparedJobs.some((job) => Boolean(job.spec.samplePlan));
  const constrained =
    planned || comparedJobs.some((job) => job.spec.taskPrompts || (job.spec.seeds ?? 1) > 1);
  const matchingPrompt = (task: string) =>
    comparedJobs.every((job) =>
      isDeepStrictEqual(job.spec.taskPrompts?.[task], comparedJobs[0]?.spec.taskPrompts?.[task]),
    );
  const matchingConditions = planned ? tasksWithMatchingConditions(comparedJobs, tasks) : undefined;
  const stats: BenchCompare["stats"] = {};
  for (const m of metrics) {
    const ms = means[m.name] ?? [];
    const { mismatch: unpairedReason } = comparisonMetric(comparedJobs, m, columns);
    const samples =
      constrained && !unpairedReason
        ? columns.map((c) => metricSamples(plans.get(c.jobId), c.valid, m.name))
        : undefined;
    const paired = new Set(
      tasks.filter(
        (task) =>
          !unpairedReason &&
          ms.every((x) => x.has(task)) &&
          matchingPrompt(task) &&
          (!matchingConditions || matchingConditions.has(task)) &&
          (!samples || matchingSamples(task, samples)),
      ),
    );
    const base = ms[0];
    stats[m.name] = {
      pairedTasks: paired.size,
      ...(unpairedReason ? { unpairedReason } : {}),
      ...(unpairedReason || constrained ? { pairedTaskIds: [...paired] } : {}),
      columns: Object.fromEntries(
        columns.map((c, i) => {
          const x = ms[i] ?? new Map();
          return [
            c.key,
            {
              all: aggregate(x),
              paired: aggregate(x, paired),
              diff:
                i > 0 && base && !unpairedReason
                  ? pairedDiff(
                      constrained ? new Map([...base].filter(([task]) => paired.has(task))) : base,
                      constrained ? new Map([...x].filter(([task]) => paired.has(task))) : x,
                    )
                  : null,
            },
          ];
        }),
      ),
    };
  }
  return {
    jobs: comparedJobs,
    columns: columns.map(({ key, jobId, method, trials }) => ({
      key,
      jobId,
      method,
      ...(getRun ? { tokenUsage: tokenUsage(solveRuns(trials, getRun)) } : {}),
    })),
    metrics,
    rows,
    stats,
  };
}
