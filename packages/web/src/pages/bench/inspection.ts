import type { BenchReport, ReportEntry } from "@zjunlp/orbit/contracts";
import { metricValue, SCORE } from "@zjunlp/orbit/metrics";
import { planRank, sampleOrder } from "@zjunlp/orbit/naming";
import type { BenchJob, MethodSummary, Trial } from "../../lib/api.ts";
import { jobPath, runPath, trialPath } from "../../lib/format.ts";

export interface ReviewRow {
  id: string;
  task: string;
  method: string;
  seed?: number;
  sampleRef?: string;
  solveRunId: string | null;
  verifyRunId: string | null;
  evaluation: ReportEntry["evaluation"];
  value: number | null;
  reportedScore?: number | null;
  /** The scoring a report revision published (absent for current rows and older revisions). */
  verdict?: ReportEntry["verdict"];
  /** A row of a published revision: its class never comes from the current trial. */
  published?: boolean;
  failure?: string;
  trial?: Trial;
  unavailable?: string;
}

type Evidence = Pick<ReviewRow, "trial" | "unavailable">;

// Reattach evidence only if the retained solve and scoring still agree with the published entry.
function evidence(t: Trial | undefined, e: ReportEntry, method: string, metric: string): Evidence {
  if (
    !t ||
    t.task !== e.task ||
    t.method !== method ||
    t.seed !== e.seed ||
    t.sampleRef !== e.sampleRef
  )
    return { unavailable: "The original sample is no longer recorded." };
  if (!e.solveRunId) return { unavailable: "This report did not record a solve run." };
  const attempts = [t, ...(t.priorAttempts ?? [])].filter((a) => a.solveRunId === e.solveRunId);
  if (!attempts.length) return { unavailable: "The adopted solve attempt is no longer recorded." };
  const attempt = attempts.find(
    (a) =>
      a.verifyRunId === e.verifyRunId || a.history.some((h) => h.verifyRunId === e.verifyRunId),
  );
  if (!attempt) return { unavailable: "The adopted verification is no longer recorded." };
  const scoring =
    attempt.verifyRunId === e.verifyRunId
      ? attempt
      : attempt.history.find((h) => h.verifyRunId === e.verifyRunId);
  if (!scoring) return { unavailable: "The adopted verification is no longer recorded." };
  const outcome = scoring.outcome;
  if (
    (outcome?.evaluation ?? "pending") !== e.evaluation ||
    outcome?.failure !== e.failure ||
    metricValue(outcome, metric) !== e.value ||
    (e.verdict &&
      (outcome?.execution !== e.verdict.execution ||
        outcome.score !== e.verdict.score ||
        outcome.maxScore !== e.verdict.maxScore))
  )
    return {
      unavailable:
        "The retained verdict differs from this report. Its evidence cannot be attributed to this revision.",
    };
  if (
    e.batch &&
    (attempt.batch?.plan.digest !== e.batch.planDigest ||
      attempt.batch.plan.attemptId !== e.batch.attemptId ||
      attempt.batch.index !== e.batch.index)
  )
    return { unavailable: "The retained batch differs from this report." };
  return {
    trial: {
      ...t,
      solveRunId: e.solveRunId,
      verifyRunId: e.verifyRunId,
      outcome,
      state: outcome ? "done" : "pending",
      issues: outcome?.issues ?? [],
      history: [],
      priorAttempts: undefined,
      batch: attempt.batch,
      verification: attempt === t ? t.verification : undefined,
      endedAt: "endedAt" in scoring ? scoring.endedAt : null,
    },
  };
}

export function reportSummary(report: BenchReport): MethodSummary[] {
  return report.methods.map((m) => ({
    method: m.method,
    trials: m.planned,
    valid: m.valid,
    invalid: m.invalid,
    unknown: m.unknown,
    pending: m.planned - m.completed,
    metrics: { [report.metric]: m.orbit },
    official: m.official ?? undefined,
  }));
}

export function sortSamples<T extends Pick<ReviewRow, "task" | "method" | "sampleRef" | "seed">>(
  rows: T[],
  plan?: { items: { sampleId: string }[] },
) {
  const rank = planRank(plan);
  return rows.sort(
    (a, b) =>
      a.task.localeCompare(b.task) || a.method.localeCompare(b.method) || sampleOrder(a, b, rank),
  );
}

export function reviewRows(
  job: BenchJob,
  trials: Trial[],
  metric: string,
  report?: BenchReport,
): ReviewRow[] {
  if (!report)
    return sortSamples(
      trials.map((t) => ({
        id: t.id,
        task: t.task,
        method: t.method,
        seed: t.seed,
        sampleRef: t.sampleRef,
        solveRunId: t.solveRunId,
        verifyRunId: t.verifyRunId,
        evaluation: t.outcome?.evaluation ?? "pending",
        value: metricValue(t.outcome, metric),
        failure: t.outcome?.failure,
        trial: t,
      })),
      job.spec.samplePlan,
    );
  const byId = new Map(trials.filter((t) => t.jobId === report.jobId).map((t) => [t.id, t]));
  return sortSamples(
    report.methods.flatMap((m) =>
      m.entries.map((e) => {
        const { trial: id, ...entry } = e;
        return {
          ...entry,
          reportedScore: report.metric === SCORE ? entry.value : undefined,
          published: true,
          id,
          method: m.method,
          ...evidence(byId.get(id), e, m.method, report.metric),
        };
      }),
    ),
    job.spec.samplePlan,
  );
}

export function binaryResult(row: ReviewRow, job: BenchJob): boolean | null {
  if (job.capabilities?.scoreKind !== "binary" || row.evaluation !== "valid") return null;
  if (row.verdict)
    return row.verdict.score === null || row.verdict.maxScore <= 0
      ? null
      : row.verdict.score === row.verdict.maxScore;
  if (row.reportedScore === 0 || row.reportedScore === 100) return row.reportedScore === 100;
  // An older revision without a verdict, on another primary metric, does not say.
  if (row.published) return null;
  const o = row.trial?.outcome;
  if (o?.evaluation !== "valid" || o.score === null || o.maxScore <= 0) return null;
  return o.score === o.maxScore;
}

export function hasIssue(row: ReviewRow) {
  return (
    !!row.unavailable ||
    (row.evaluation !== "pending" && row.evaluation !== "valid") ||
    !!row.trial?.outcome?.issues.length
  );
}

export function filterRows(rows: ReviewRow[], job: BenchJob, q: URLSearchParams) {
  const method = q.get("method"),
    seed = q.get("seed"),
    task = q.get("task"),
    search = q.get("q")?.trim().toLowerCase();
  const filter = q.get("result");
  return rows.filter((row) => {
    if (
      (method && row.method !== method) ||
      (seed && (row.sampleRef ?? String(row.seed)) !== seed) ||
      (task && row.task !== task) ||
      (search && !row.task.toLowerCase().includes(search))
    )
      return false;
    switch (filter) {
      case "unfinished":
        return binaryResult(row, job) === false;
      case "invalid":
        return row.evaluation === "invalid";
      case "issues":
        return hasIssue(row);
      case "active":
        return row.evaluation === "pending";
      default:
        return true;
    }
  });
}

export const pageSize = 50;
export function resultPage(rows: ReviewRow[], q: URLSearchParams) {
  const matrix = q.get("view") === "matrix";
  const tasks = [...new Set(rows.map((t) => t.task))];
  const count = matrix ? tasks.length : rows.length;
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(Math.max(1, Math.floor(Number(q.get("page"))) || 1), pages);
  const start = (page - 1) * pageSize;
  const end = Math.min(start + pageSize, count);
  const selected = new Set(tasks.slice(start, end));
  return {
    page,
    pages,
    start,
    end,
    count,
    rows: matrix ? rows.filter((row) => selected.has(row.task)) : rows.slice(start, end),
  };
}

export function reviewQuery(source: URLSearchParams, page?: number) {
  const q = new URLSearchParams();
  for (const key of ["report", "result", "method", "seed", "task", "q", "view", "metric", "page"]) {
    const value = source.get(key);
    if (value !== null) q.set(key, value);
  }
  if (page !== undefined) {
    if (page > 1) q.set("page", String(page));
    else q.delete("page");
  }
  return q;
}

export function reviewHref(job: string, source: URLSearchParams, row?: ReviewRow, page?: number) {
  const q = reviewQuery(source, page);
  return (row ? trialPath(job, row.id) : jobPath(job)) + (q.size ? `?${q}` : "");
}

/** A shared solve may have several owners and several scores. Its tags cannot pin a review. */
export function reviewRunQuery(source: URLSearchParams, trial?: Pick<Trial, "jobId" | "id">) {
  if (!source.has("report")) return new URLSearchParams();
  const q = reviewQuery(source);
  q.set("job", trial?.jobId ?? source.get("job") ?? "");
  q.set("trial", trial?.id ?? source.get("trial") ?? "");
  return q;
}

export function reviewRunHref(id: string, source: URLSearchParams, trial: Trial) {
  const q = reviewRunQuery(source, trial);
  return runPath(id) + (q.size ? `?${q}` : "");
}

export function evidenceHref(source: URLSearchParams, href: string) {
  const q = new URLSearchParams(source);
  q.delete("file");
  for (const [key, value] of new URLSearchParams(href)) q.set(key, value);
  return `?${q}`;
}
