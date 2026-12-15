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

/**
 * The outcome a report adopted for a trial: the scoring of `verifyRunId` (or, for a solve verified
 * in place, of the solve itself) in the current attempt, its history or a prior attempt. Undefined
 * when the trial no longer records that combination.
 */
export function adoptedOutcome(
  trial: Trial,
  solveRunId: string,
  verifyRunId: string | null,
): Outcome | null | undefined {
  for (const a of [trial, ...(trial.priorAttempts ?? [])]) {
    if (a.solveRunId !== solveRunId) continue;
    if (a.verifyRunId === verifyRunId) return a.outcome;
    const h = a.history.find((x) => x.verifyRunId === verifyRunId);
    if (h) return h.outcome;
  }
  return undefined;
}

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
  solveRunId: string,
): ContextOutcome {
  const adopted = adoptedOutcome(trial, solveRunId, entry.verifyRunId);
  if (entry.verdict)
    return {
      execution: entry.verdict.execution,
      evaluation: entry.evaluation === "pending" ? "unknown" : entry.evaluation,
      score: entry.verdict.score,
      maxScore: entry.verdict.maxScore,
      cleanup: adopted?.cleanup ?? "done",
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
  return contextOutcome(adopted);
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
      const outcome = publishedOutcome(report, entry, trial, entry.solveRunId);
      add(
        entry.solveRunId,
        [context(trial, "solve", entry.solveRunId !== trial.solveRunId, outcome)],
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
