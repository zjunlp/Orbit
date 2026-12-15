import {
  type BenchJob,
  type BenchReport,
  type ExportTrialContext,
  isTerminal,
  type Outcome,
  type ReportEntry,
  type Run,
  sampleIdentity,
  type TrajectoryExportRequest,
  type Trial,
  type TrialVerification,
} from "../../contracts/index.ts";
import { metricValue } from "../../contracts/metrics.ts";
import { NotFoundError, UserError } from "../../lib/errors.ts";
import { nowIso } from "../../lib/ids.ts";
import type { Store } from "../../store/index.ts";
import { buildReport } from "../summary.ts";
import { classify, selectSamples } from "./selection.ts";

export interface ExportSelection {
  run: Run;
  contexts: ExportTrialContext[];
  /** The trajectory digest a report revision pinned (null: none was saved); absent: current. */
  trajectory?: string | null;
}

/** The scoring a report entry adopted and the attempt it belongs to, as the trial now records them. */
export interface AdoptedScoring {
  outcome: Outcome | null;
  /** One-based positions, as D3 numbers them. */
  attempt: number;
  scoring: number;
  verification?: TrialVerification;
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
  const scorings = [
    ...attempt.history,
    { verifyRunId: attempt.verifyRunId, outcome: attempt.outcome },
  ];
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

/** The job's current results as an unpublished report (revision 0), so all reads select alike. */
export function currentReport(job: BenchJob, trials: Trial[]): BenchReport {
  return buildReport(job, trials, "backfill", 0, nowIso());
}

type ContextOutcome = ExportTrialContext["outcome"];
const contextOutcome = (o: Outcome | null | undefined): ContextOutcome =>
  o
    ? {
        execution: o.execution,
        evaluation: o.evaluation,
        score: o.score,
        maxScore: o.maxScore,
        cleanup: o.cleanup,
      }
    : null;

/**
 * The scoring an entry published. Frozen verdicts are used as written. An older entry only recorded
 * the primary metric, so the retained outcome must still agree with it, or the revision's verdict is
 * no longer known and the export refuses.
 */
function publishedOutcome(
  report: BenchReport,
  entry: ReportEntry,
  trial: Trial,
  scoring: AdoptedScoring | undefined,
): ContextOutcome {
  const adopted = scoring?.outcome;
  const cleanup = frozenCleanup(entry) ?? adopted?.cleanup ?? "done";
  if (entry.verdict)
    return {
      execution: entry.verdict.execution,
      evaluation: entry.evaluation === "pending" ? "unknown" : entry.evaluation,
      score: entry.verdict.score,
      maxScore: entry.verdict.maxScore,
      cleanup,
    };
  if (report.revision === 0) return contextOutcome(adopted);
  if (adopted === undefined)
    throw new UserError(
      `report ${report.revision} adopted Runs of trial ${trial.id} that it no longer records; the evidence is gone`,
    );
  if (
    (adopted?.evaluation ?? "pending") !== entry.evaluation ||
    (adopted?.failure ?? undefined) !== entry.failure ||
    (adopted ? metricValue(adopted, report.metric) : null) !== entry.value
  )
    throw new UserError(
      `trial ${trial.id} was judged again after report ${report.revision}; that revision's verdict can no longer be exported`,
    );
  const outcome = contextOutcome(adopted);
  return outcome && { ...outcome, cleanup };
}

/**
 * The reports an export of jobs or trials selects from: the pinned revision of one job, else each
 * job's current results, restricted to the named trials.
 */
export function exportReports(
  store: Store,
  request: Pick<TrajectoryExportRequest, "jobs" | "trials" | "reportRevision">,
): { report: BenchReport; trials?: string[] }[] {
  if (request.reportRevision !== undefined) {
    const jobId = request.jobs[0] as string;
    const report = store.report(jobId, request.reportRevision);
    if (!report)
      throw new NotFoundError(`Job ${jobId} has no report revision ${request.reportRevision}`);
    return [{ report }];
  }
  const current = (id: string) => {
    const job = store.getJob(id);
    if (!job) throw new NotFoundError(`Job ${id} not found`);
    return currentReport(job, store.trials(id));
  };
  const reports: { report: BenchReport; trials?: string[] }[] = [...new Set(request.jobs)].map(
    (id) => ({ report: current(id) }),
  );
  const byJob = new Map<string, string[]>();
  for (const id of new Set(request.trials)) {
    const trial = store.getTrial(id);
    if (!trial) throw new NotFoundError(`Trial ${id} not found`);
    byJob.set(trial.jobId, [...(byJob.get(trial.jobId) ?? []), id]);
  }
  for (const [jobId, trials] of byJob) reports.push({ report: current(jobId), trials });
  return reports;
}

/** Freeze selection and scoring metadata before loading any local or worker evidence. */
export function selectTrajectories(
  store: Store,
  request: TrajectoryExportRequest,
): ExportSelection[] {
  const selected = new Map<string, ExportSelection>();
  const add = (id: string, contexts: ExportTrialContext[], trajectory?: string | null) => {
    const existing = selected.get(id);
    if (existing) {
      for (const context of contexts)
        if (!existing.contexts.some((c) => c.trial === context.trial && c.phase === context.phase))
          existing.contexts.push(context);
      return;
    }
    const run = store.getRun(id);
    if (!run) throw new NotFoundError(`Run ${id} not found`);
    if (!isTerminal(run.state) || run.cleanup !== "done")
      throw new UserError(`Run ${id} must be finished with confirmed cleanup`);
    selected.set(id, { run, contexts, ...(trajectory !== undefined ? { trajectory } : {}) });
    if (selected.size > 1000)
      throw new UserError("export is limited to 1000 Runs; narrow the selection");
  };
  const jobs = new Map<string, BenchJob>();
  const jobOf = (id: string) => {
    const job = jobs.get(id) ?? store.getJob(id);
    if (!job) throw new NotFoundError(`Job ${id} not found`);
    jobs.set(id, job);
    return job;
  };
  const context = (
    trial: Trial,
    phase: ExportTrialContext["phase"],
    priorAttempt: boolean,
    outcome: ContextOutcome,
  ): ExportTrialContext => {
    const job = jobOf(trial.jobId);
    const revision = job.revisions[trial.method];
    return {
      trial: trial.id,
      job: job.id,
      benchmark: job.spec.benchmark,
      task: trial.task,
      method: trial.method,
      revision: revision?.revision ?? null,
      revisionApproximate: revision?.approximate ?? null,
      sample: sampleIdentity(trial),
      phase,
      priorAttempt,
      outcome,
    };
  };

  // An explicit Run carries the scoring of the execution it belongs to: a prior attempt or an old
  // verification keeps its own verdict rather than a later retry's.
  const filtered =
    request.tasks.length > 0 ||
    request.methods.length > 0 ||
    request.validOnly ||
    request.outcome !== undefined;
  const runMatches = (trial: Trial, outcome: Outcome | null) => {
    if (request.tasks.length && !request.tasks.includes(trial.task)) return false;
    if (request.methods.length && !request.methods.includes(trial.method)) return false;
    if (request.validOnly && outcome?.evaluation !== "valid") return false;
    return !request.outcome || classify(outcome) === request.outcome;
  };
  for (const id of new Set(request.runs)) {
    const trials = store.trialsByRun(id);
    const contexts = trials.flatMap((trial) => {
      const attempt = (trial.priorAttempts ?? []).find(
        (a) =>
          a.solveRunId === id ||
          a.verifyRunId === id ||
          a.history.some((h) => h.verifyRunId === id),
      );
      const source = attempt ?? trial;
      const outcome = source.history.find((h) => h.verifyRunId === id)?.outcome ?? source.outcome;
      if (!runMatches(trial, outcome)) return [];
      const phase = source.solveRunId === id ? "solve" : "verify";
      return [context(trial, phase, Boolean(attempt), contextOutcome(outcome))];
    });
    if (contexts.length || (!trials.length && !filtered)) add(id, contexts);
    else if (!store.getRun(id)) throw new NotFoundError(`Run ${id} not found`);
  }

  const filter = {
    methods: request.methods,
    tasks: request.tasks,
    validOnly: request.validOnly,
    outcome: request.outcome,
  };
  for (const { report, trials } of exportReports(store, request))
    for (const { entry } of selectSamples(report, { ...filter, trials }).samples) {
      const trial = store.getTrial(entry.trial);
      if (!trial)
        throw new NotFoundError(`Trial ${entry.trial} of report ${report.revision} not found`);
      if (!entry.solveRunId) throw new UserError(`Trial ${trial.id} has no solve Run`);
      const scoring = adoptedScoring(trial, entry);
      const outcome = publishedOutcome(report, entry, trial, scoring);
      add(
        entry.solveRunId,
        [context(trial, "solve", scoring?.prior ?? entry.solveRunId !== trial.solveRunId, outcome)],
        entry.trajectory,
      );
    }

  if (!selected.size) throw new UserError("no trajectories match the selection");
  for (const entry of selected.values()) {
    const owners = store.trialsByRun(entry.run.id);
    if (owners.some((trial) => !entry.contexts.some((ctx) => ctx.trial === trial.id)))
      throw new UserError(
        `Run ${entry.run.id} is shared with excluded trials; export the whole batch or use separate Runs`,
      );
  }
  return [...selected.values()].sort((a, b) => a.run.id.localeCompare(b.run.id));
}
