import {
  type BenchCompare,
  type BenchCoverage,
  type BenchJobDetail,
  type BenchJobSummaryList,
  type Benchmark,
  type BenchReport,
  type BenchResources,
  type BenchTask,
  type BenchUsage,
  formatCalibration,
  type MethodSummary,
  type MetricSpec,
  type ReportEntry,
  sampleLabel,
} from "../contracts/index.ts";
import {
  comparisonMetric,
  fmtCi,
  fmtMetric,
  formatOfficialCoverage,
  primaryMetric,
  resolveMetrics,
} from "../contracts/metrics.ts";
import { formatTokens, formatTokenUsage, compactTable as table } from "./format.ts";

export type Job = BenchJobSummaryList["jobs"][number];

/** `72.5% ±3.2`: a metric's mean with the half width of its 95% CI. */
export const statText = (s: MethodSummary["metrics"][string] | undefined, m: MetricSpec) =>
  s ? `${fmtMetric(s.mean, m)}${fmtCi(s, m) ? ` ${fmtCi(s, m)}` : ""}` : "-";

export function summaryLine(s: MethodSummary, m: MetricSpec): string {
  const bad = [
    s.invalid ? `${s.invalid} invalid` : "",
    s.unknown ? `${s.unknown} unknown` : "",
    s.pending ? `${s.pending} pending` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `${s.method} ${statText(s.metrics[m.name], m)} (${s.valid}/${s.trials} valid${bad ? `; ${bad}` : ""})`;
}

function officialResults(summary: MethodSummary[], metrics: MetricSpec[]): string {
  return summary
    .map((s) => {
      const o = s.official;
      if (!o) return `${s.method} -`;
      const m = metrics.find((x) => x.name === o.metric);
      return `${s.method} ${o.value === null ? "-" : m ? fmtMetric(o.value, m) : String(o.value)} (${formatOfficialCoverage(o, s.trials)})`;
    })
    .join(" · ");
}

export function formatEvaluation(
  result: Pick<ReportEntry, "evaluation" | "failure"> | null,
): string {
  if (!result) return "-";
  return result.evaluation + (result.failure ? ` (${result.failure})` : "");
}

export function formatWaitSummary({ job, summary }: BenchJobDetail): string {
  const metrics = resolveMetrics(job.metrics);
  if (job.official) return `Official · ${job.official.name} · ${officialResults(summary, metrics)}`;
  const m = primaryMetric(metrics);
  return `Orbit ${m.label} (task mean) · ${summary.map((s) => summaryLine(s, m)).join(" · ")}`;
}

export function formatBenchmarks(bs: Benchmark[]): string {
  if (bs.length === 0) return "no benchmarks; add one with `orbit bench add`";
  return table([
    ["NAME", "ADAPTER", "PATH", "RESOURCES"],
    ...bs.map((b) => [b.name, b.adapter, b.path, b.resources ?? "-"]),
  ]);
}

export function formatTasks(ts: BenchTask[]): string {
  if (ts.length === 0) return "no tasks";
  const ok = ts.filter((t) => t.supported).length;
  const rows = [["TASK", "OK", "TITLE / REASON"]];
  for (const t of ts)
    rows.push([
      t.id,
      !t.supported ? "no" : t.methodLimit ? t.methodLimit.methods.join("/") : "yes",
      (t.supported ? t.title : t.reason) ?? "",
    ]);
  return `${table(rows)}\n${ok}/${ts.length} supported`;
}

export function formatCoverage(c: BenchCoverage, all: boolean): string {
  const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");
  const suites = [["SUITE", "SUPPORTED", "TASKS", "%"]];
  for (const s of c.suites)
    suites.push([s.suite, String(s.supported), String(s.total), pct(s.supported, s.total)]);
  const reasons = [["TASKS", "REASON", "SUITES"]];
  for (const r of all ? c.reasons : c.reasons.slice(0, 15))
    reasons.push([
      String(r.tasks),
      r.reason,
      r.suites.length > 4
        ? `${r.suites.slice(0, 4).join(", ")} +${r.suites.length - 4}`
        : r.suites.join(", "),
    ]);
  return [
    `${c.supported}/${c.total} tasks supported (${pct(c.supported, c.total)}) — supported means Orbit can run the task under its conditions, not that it is calibrated`,
    "",
    table(suites),
    ...(c.reasons.length
      ? [
          "",
          table(reasons),
          ...(all || c.reasons.length <= 15 ? [] : [`(${c.reasons.length - 15} more; --all)`]),
        ]
      : []),
  ].join("\n");
}

function jobProgress(state: Job["state"], summary: MethodSummary[]) {
  const pending = summary.some((s) => s.pending > 0);
  const label =
    pending && state !== "running"
      ? state === "cancelled"
        ? "cancelled (pending)"
        : "verifying"
      : state;
  return { label, pending };
}

export function jobRow(j: Job) {
  const m = primaryMetric(resolveMetrics(j.metrics));
  return [
    j.id,
    jobProgress(j.state, j.summary).label,
    j.spec.benchmark,
    j.spec.name ?? "-",
    m.label,
    j.summary.map((s) => summaryLine(s, m)).join(" | "),
  ];
}

export function formatJobRows(rows: string[][]): string {
  if (!rows.length) return "no bench jobs";
  return table([["ID", "STATE", "BENCHMARK", "NAME", "METRIC", "METHODS"], ...rows]);
}

export function formatReport(r: BenchReport): string {
  const v = (x: number | null | undefined) => (x === null || x === undefined ? "-" : x.toFixed(2));
  const lines = [
    `${r.jobId} revision ${r.revision} (${r.reason}, ${r.createdAt})`,
    ...(r.deliverable === false ? ["cleanup unconfirmed · SDK delivery blocked"] : []),
    `plan ${r.planDigest} · ${r.aggregator} · metric ${r.metric}`,
    r.official
      ? `official rule ${r.official.name}${r.official.version ? ` ${r.official.version}` : ""}: errors ${r.official.errors}, unit ${r.official.unit}`
      : "official rule: none declared by the adapter",
    "",
    table([
      [
        "METHOD",
        "PLANNED",
        "DONE",
        "VALID",
        "INVALID",
        "UNKNOWN",
        "ORBIT",
        "OFFICIAL",
        "TOKENS",
        "FAILURES",
      ],
      ...r.methods.map((m) => [
        m.method,
        String(m.planned),
        String(m.completed),
        String(m.valid),
        String(m.invalid),
        String(m.unknown),
        v(m.orbit?.mean),
        m.official
          ? `${v(m.official.value)} (${formatOfficialCoverage(m.official, m.planned)})`
          : "-",
        formatTokenUsage(m.tokenUsage),
        Object.entries(m.failures)
          .map(([k, n]) => `${k}:${n}`)
          .join(" "),
      ]),
    ]),
    "",
    table([
      [
        "METHOD",
        "SAMPLE",
        "EVAL",
        "VALUE",
        "TRIAL",
        "ATTEMPT",
        "SCORING",
        "CLEANUP",
        "SOLVE",
        "VERIFY",
        "TOKENS",
      ],
      ...r.methods.flatMap((m) =>
        m.entries.map((e) => [
          m.method,
          e.sample,
          formatEvaluation(e),
          v(e.value),
          e.trial,
          String(e.attempt ?? "-"),
          String(e.scoring ?? "-"),
          e.cleanup ?? "-",
          e.solveRunId ?? "-",
          e.verifyRunId ?? "-",
          formatTokens(e.tokens, true),
        ]),
      ),
    ]),
  ];
  return lines.join("\n");
}

function calibrationLines({ job, calibration }: BenchJobDetail): string[] {
  if (!calibration) return [];
  const state = job.state === "cancelled" ? job.state : calibration.phase;
  if (state === "done") return [formatCalibration(calibration)];
  const label = calibration.mode === "policy" ? "Policy integration" : "Calibration";
  return [`${label}: ${state}`];
}

export function formatJob(d: BenchJobDetail): string {
  const { job } = d;
  const { label, pending } = jobProgress(job.state, d.summary);
  const metrics = resolveMetrics(job.metrics);
  const lines = [
    `${job.id}  ${label}  ${job.spec.benchmark}${job.spec.name ? `  (${job.spec.name})` : ""}`,
    ...(job.policyWarnings ?? []).map((warning) => `Warning: ${warning}`),
    ...calibrationLines(d),
    ...(job.source
      ? [
          `benchmark at ${job.source.describe ?? job.source.commit.slice(0, 12)}${job.source.dirty && !job.source.describe?.endsWith("-dirty") ? " (dirty)" : ""}`,
        ]
      : []),
    ...(job.capabilities
      ? [
          `score: ${job.capabilities.scoreKind} · recheck: ${job.capabilities.rescore}`,
          ...Object.entries(job.capabilities.conditions).map(([key, value]) => `${key}: ${value}`),
        ]
      : []),
    "",
    table([
      [
        "METHOD",
        "VALID",
        ...(pending ? ["PENDING"] : []),
        ...metrics.map((m) => m.label.toUpperCase()),
      ],
      ...d.summary.map((s) => [
        s.method,
        `${s.valid}/${s.trials}`,
        ...(pending ? [String(s.pending)] : []),
        ...metrics.map((m) => statText(s.metrics[m.name], m)),
      ]),
    ]),
    "Means over tasks of the per-task mean of valid trials; ± is the 95% CI clustered by task.",
    ...(job.official
      ? [
          `Official (${job.official.name}${job.official.version ? ` ${job.official.version}` : ""}; errors ${job.official.errors === "fail" ? "count as failures" : "excluded"}, mean over ${job.official.unit}s): ` +
            officialResults(d.summary, metrics),
        ]
      : []),
    "",
  ];
  const rows = [["TASK", "METHOD", "SEED", "STATE", "EVAL", "SCORE", "SOLVE", "VERIFY", "ISSUES"]];
  for (const t of d.trials) {
    const o = t.outcome;
    const issues = o?.issues ?? t.issues;
    rows.push([
      t.task,
      t.method,
      sampleLabel(t),
      t.state,
      formatEvaluation(o),
      (o?.score == null ? "-" : `${o.score}/${o.maxScore}`) +
        (t.history.length
          ? ` (was ${t.history.map((h) => (h.automaticRetry ? "invalid, retried automatically" : (h.outcome.score ?? h.outcome.evaluation))).join(", ")})`
          : ""),
      t.solveRunId ?? "-",
      t.verifyRunId ?? "-",
      (o && o.cleanup !== "done" ? [`cleanup ${o.cleanup}`, ...issues] : issues).join("; "),
    ]);
  }
  return [...lines, table(rows)].join("\n");
}

export function formatRegistrationResources(file: BenchResources | null | undefined): string {
  if (file === undefined)
    return "Resource file preview not returned by this daemon; inspect the file directly.";
  if (file === null) return "No resource file; the adapter supplies solve requests.";
  const defaults = ["cpus", "memGB", "gpus", "gpuMemGB", "gpuReservationGB", "timeoutMin"] as const;
  const values =
    defaults
      .filter((key) => file.default[key] !== undefined)
      .map((key) => `${key}=${file.default[key]}`)
      .join(" ") || "none";
  return `File defaults: ${values}\n${Object.keys(file.tasks).length} task-specific entries (full values in --json).\nTask entries override file defaults; file values override the adapter. Solve only; evaluation timeout wins. These are file overrides, not final Run requests.`;
}

export const gb = (v: number | null | undefined) => (v == null ? "-" : String(v));

export function formatUsageTable(u: BenchUsage): string {
  if (u.rows.length === 0)
    return "No sizing data. Choose a job with a finished Agent solve. Empty and oracle controls are excluded.";
  const rows = [
    [
      "TASK",
      "RUNS sampled/total",
      "RAM RUNS",
      "CPU RUNS",
      "MEM GiB total/main",
      "GPU GiB total/card",
      "GPU GiB reserve/min",
      "GPU RUNS",
      "CPU total/main",
      "MIN max/limit",
      "TOKENS",
      "SUGGEST",
      "NOTES",
    ],
  ];
  for (const r of u.rows) {
    const q = r.requested;
    rows.push([
      r.task,
      r.totalRuns === undefined ? "?/?" : `${r.runs}/${r.totalRuns}`,
      `${r.memoryMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${r.cpuMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${gb(r.peakMemGB)}/${gb(q.memGB)}`,
      `${gb(r.peakGpuMemGB)}/${gb(r.peakGpuMemPerCardGB)}`,
      q.gpus ? `${gb(q.gpuReservationGB)}/${gb(q.gpuMemGB)}` : "-",
      `${r.gpuMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${gb(r.peakCpus)}/${gb(q.cpus)}`,
      `${gb(r.maxMinutes)}/${gb(q.timeoutMin)}`,
      formatTokenUsage(r.tokenUsage),
      Object.entries(r.suggest)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ") || "-",
      r.notes.join("; "),
    ]);
  }
  return `${table(rows)}\nCoverage counts finished attempts with each resource measured; ? means unknown historical coverage.\nPeaks include service containers; requests describe the main container.\nSuggestions are not applied: edit the resources file (bench add --resources) yourself.`;
}

/** Suggested changes as `tasks` entries of a resources file, with the measurements as evidence. */
export function suggestFragment(u: BenchUsage): { tasks: Record<string, object> } {
  const tasks: Record<string, object> = {};
  for (const r of u.rows) {
    if (Object.keys(r.suggest).length === 0) continue;
    tasks[r.task] = {
      ...r.suggest,
      evidence:
        `orbit bench usage ${u.jobs.join(" ")}: ` +
        (r.totalRuns === undefined
          ? `${r.runs} usage record(s), sampling coverage unknown, `
          : `${r.runs} sampled of ${r.totalRuns} finished run(s), `) +
        `peak total memory ${gb(r.peakMemGB)} GiB, ` +
        `peak GPU total ${gb(r.peakGpuMemGB)} GiB, per-card peak ${gb(r.peakGpuMemPerCardGB)} GiB, total peak CPU ${gb(r.peakCpus)}, longest ${gb(r.maxMinutes)} min` +
        (r.notes.length ? `; ${r.notes.join("; ")}` : ""),
    };
  }
  return { tasks };
}

/** One metric of a comparison: per-task cells, means over all and paired tasks, Δ to the first column. */
export function formatCompare(c: BenchCompare, metric?: string): string {
  const m = metric ? c.metrics.find((x) => x.name === metric) : primaryMetric(c.metrics);
  if (!m)
    throw new Error(
      `metric ${metric} is not shared by these jobs (${c.metrics.map((x) => x.name).join(", ")})`,
    );
  const st = c.stats[m.name];
  const { forJob, mismatch } = comparisonMetric(c.jobs, m, c.columns);
  const reason = st?.unpairedReason ?? mismatch;
  const keys = c.columns.map((x) => x.key);
  const col = (k: string) => st?.columns[k];
  const rows = [[`TASK · ${m.label}`, ...keys]];
  for (const r of c.rows)
    rows.push([
      r.task,
      ...c.columns.map(({ key, jobId }) => {
        const n = r.counts[key];
        return n ? `${fmtMetric(r.values[m.name]?.[key], forJob(jobId))} (${n})` : "";
      }),
    ]);
  rows.push([
    "mean (all tasks)",
    ...c.columns.map(({ key, jobId }) => statText(col(key)?.all ?? undefined, forJob(jobId))),
  ]);
  if (!reason) {
    const tasks = (n: number) => `${n} task${n === 1 ? "" : "s"}`;
    rows.push([
      `mean (paired, ${tasks(st?.pairedTasks ?? 0)})`,
      ...keys.map((k) => statText(col(k)?.paired ?? undefined, m)),
    ]);
    rows.push([
      `Δ vs ${keys[0] ?? "-"} (paired)`,
      ...keys.map((k, i) => {
        const d = col(k)?.diff;
        if (i === 0 || !d) return i === 0 ? "" : "-";
        const ci = fmtCi(d, m);
        const count = d.tasks === st?.pairedTasks ? "" : ` (${tasks(d.tasks)})`;
        return `${fmtMetric(d.mean, m, true)}${ci ? ` ${ci}` : ""}${count}`;
      }),
    ]);
  }
  const others = c.metrics.filter((x) => x.name !== m.name).map((x) => x.name);
  return [
    table(rows),
    reason
      ? `No paired result. ${reason}`
      : "Paired means use tasks shared by all columns. Δ averages per-task differences from the first column. ± is the 95% CI clustered by task.",
    ...(others.length ? [`other metrics: ${others.join(", ")} (--metric <name>)`] : []),
    "tokens (all solve attempts)",
    ...c.columns.map(({ key, tokenUsage }) => `  ${key}  ${formatTokenUsage(tokenUsage)}`),
  ].join("\n");
}
