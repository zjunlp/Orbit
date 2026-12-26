import type { BenchReport, ReportEntry, SamplePlan } from "@zjunlp/orbit/contracts";
import { adoptedScoring, frozenCleanup, metricValue, SCORE } from "@zjunlp/orbit/metrics";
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
  if (!e.solveRunId && e.attempt === undefined)
    return { unavailable: "This report did not record a solve run." };
  const scoring = adoptedScoring(t, e);
  if (!scoring) return { unavailable: "The adopted attempt or scoring is no longer recorded." };
  const { outcome, batch } = scoring;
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
    (batch?.plan.digest !== e.batch.planDigest ||
      batch.plan.attemptId !== e.batch.attemptId ||
      batch.index !== e.batch.index)
  )
    return { unavailable: "The retained batch differs from this report." };
  return {
    trial: {
      ...t,
      solveRunId: e.solveRunId,
      verifyRunId: e.verifyRunId,
      outcome: outcome && {
        ...outcome,
        // A legacy non-score revision has no raw score to display in the Trial detail.
        score: e.verdict || metric === SCORE ? outcome.score : null,
        cleanup: frozenCleanup(e) ?? outcome.cleanup,
        environmentDigests: e.environmentDigests,
        metrics: e.verdict ? e.verdict.metrics : outcome.metrics,
      },
      state: outcome ? "done" : "pending",
      issues: outcome?.issues ?? [],
      history: [],
      priorAttempts: undefined,
      batch,
      verification: scoring.verification,
      source: scoring.source,
      endedAt: scoring.endedAt,
    },
  };
}

export function reportEvidence(report: BenchReport, trials: Trial[], id: string): Evidence {
  for (const method of report.methods) {
    const entry = method.entries.find((e) => e.trial === id);
    if (entry) {
      const trial = trials.find((t) => t.id === id && t.jobId === report.jobId);
      return evidence(trial, entry, method.method, report.metric);
    }
  }
  return {};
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
  return filterResults(filterSamples(rows, q), job, q.get("result"));
}

export function filterSamples(rows: ReviewRow[], q: URLSearchParams) {
  const method = q.get("method"),
    seed = q.get("seed"),
    task = q.get("task"),
    query = q.get("q")?.trim(),
    search = query?.toLowerCase();
  if (!method && !seed && !task && !search) return rows;
  return rows.filter(
    (row) =>
      (!method || row.method === method) &&
      (!seed || (row.sampleRef ?? String(row.seed)) === seed) &&
      (!task || row.task === task) &&
      (!search ||
        row.task.toLowerCase().includes(search) ||
        row.id === query ||
        row.solveRunId === query ||
        row.verifyRunId === query),
  );
}

export function filterResults(rows: ReviewRow[], job: BenchJob, filter: string | null) {
  if (!filter || filter === "all") return rows;
  return rows.filter((row) => {
    switch (filter) {
      case "unfinished":
        return binaryResult(row, job) === false;
      case "invalid":
      case "unknown":
        return row.evaluation === filter;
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
  const tasks = matrix ? [...new Set(rows.map((t) => t.task))] : [];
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

export function matrixListHref(job: string, query: URLSearchParams, task: string, method: string) {
  const next = reviewQuery(query, 1);
  next.set("view", "list");
  next.set("task", task);
  next.set("method", method);
  return reviewHref(job, next);
}

export const samplePageSize = 100;
export function sampleChoices(
  items: SamplePlan["items"],
  selected: string,
  search: string,
  page: number,
) {
  const needle = search.trim().toLowerCase();
  const matches = needle
    ? items.filter((s) =>
        `${s.taskId} ${s.initialStateId} ${s.repetition} ${s.sampleId}`
          .toLowerCase()
          .includes(needle),
      )
    : items;
  const pages = Math.max(1, Math.ceil(matches.length / samplePageSize));
  const current = Math.min(page, pages - 1);
  const start = current * samplePageSize;
  const choices = matches.slice(start, start + samplePageSize);
  const end = start + choices.length;
  // Keep deep links and the active filter visible when browsing another page or search.
  if (selected && !choices.some((s) => s.sampleId === selected)) {
    const active = items.find((s) => s.sampleId === selected);
    if (active) choices.unshift(active);
  }
  return { choices, current, pages, start, end, count: matches.length };
}

export const invalidReportVersion =
  "Invalid report version. Choose a single positive revision number.";

export function reportSelection(query: URLSearchParams) {
  const requested = query.get("report");
  const invalid =
    requested !== null &&
    (query.getAll("report").length !== 1 ||
      !/^[1-9]\d*$/.test(requested) ||
      !Number.isSafeInteger(Number(requested)));
  return { requested, invalid, revision: invalid ? null : requested };
}

export function reviewQuery(source: URLSearchParams, page?: number) {
  const q = new URLSearchParams();
  // Leave duplicates visible to the report picker until the reviewer chooses a version.
  for (const revision of source.getAll("report")) q.append("report", revision);
  for (const key of ["result", "method", "seed", "task", "q", "view", "metric", "page"]) {
    const value = source.get(key);
    if (value !== null) q.set(key, value);
  }
  if (page !== undefined) {
    if (page > 1) q.set("page", String(page));
    else q.delete("page");
  }
  return q;
}

export function reviewHref(
  job: string,
  source: URLSearchParams,
  row?: Pick<ReviewRow, "id">,
  page?: number,
) {
  const q = reviewQuery(source, page);
  return (row ? trialPath(job, row.id) : jobPath(job)) + (q.size ? `?${q}` : "");
}

/** A shared solve's tags name only the first trial, even when reviewing current results. */
export function reviewRunQuery(source: URLSearchParams, trial?: Trial, run = trial?.solveRunId) {
  const shared = trial?.batch && trial.batch.plan.members.length > 1 && run === trial.solveRunId;
  const q = reviewQuery(source);
  if (trial && !shared && !q.size) return;
  q.set("job", trial?.jobId ?? source.get("job") ?? "");
  q.set("trial", trial?.id ?? source.get("trial") ?? "");
  return q;
}

export function reviewRunHref(id: string, source: URLSearchParams, trial: Trial) {
  const q = reviewRunQuery(source, trial, id);
  return runPath(id) + (q ? `?${q}` : "");
}

export function evidenceHref(source: URLSearchParams, href: string) {
  const q = new URLSearchParams(source);
  q.delete("file");
  for (const [key, value] of new URLSearchParams(href)) q.set(key, value);
  return `?${q}`;
}
