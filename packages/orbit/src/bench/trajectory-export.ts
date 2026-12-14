import {
  type ExportTrialContext,
  isTerminal,
  type Outcome,
  type Run,
  sampleIdentity,
  type TrajectoryExportRequest,
  type Trial,
} from "../contracts/index.ts";
import { metricValue } from "../contracts/metrics.ts";
import { NotFoundError, UserError } from "../lib/errors.ts";
import type { Store } from "../store/index.ts";

export interface ExportSelection {
  run: Run;
  contexts: ExportTrialContext[];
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

/** Freeze selection and scoring metadata before loading any local or worker evidence. */
export function selectTrajectories(
  store: Store,
  request: TrajectoryExportRequest,
): ExportSelection[] {
  const selected = new Map<string, ExportSelection>();
  const matches = (trial: Trial, outcome: Outcome | null) => {
    if (request.tasks.length && !request.tasks.includes(trial.task)) return false;
    if (request.methods.length && !request.methods.includes(trial.method)) return false;
    if (request.validOnly && outcome?.evaluation !== "valid") return false;
    if (request.outcome) {
      if (outcome?.evaluation !== "valid" || outcome.score === null || outcome.maxScore <= 0)
        return false;
      const pass = outcome.score >= outcome.maxScore;
      if (pass !== (request.outcome === "pass")) return false;
    }
    return true;
  };
  const add = (id: string, contexts: ExportTrialContext[]) => {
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
    selected.set(id, { run, contexts });
    if (selected.size > 1000)
      throw new UserError("export is limited to 1000 Runs; narrow the selection");
  };
  const context = (
    trial: Trial,
    id: string,
    pinned?: Outcome | null,
  ): ExportTrialContext | null => {
    const attempt = (trial.priorAttempts ?? []).find(
      (a) =>
        a.solveRunId === id || a.verifyRunId === id || a.history.some((h) => h.verifyRunId === id),
    );
    const source = attempt ?? trial;
    const history = source.history.find((h) => h.verifyRunId === id);
    const outcome = pinned !== undefined ? pinned : (history?.outcome ?? source.outcome);
    if (!matches(trial, outcome)) return null;
    const job = store.getJob(trial.jobId);
    if (!job) throw new NotFoundError(`Job ${trial.jobId} not found`);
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
      phase: source.solveRunId === id ? "solve" : "verify",
      priorAttempt: Boolean(attempt),
      outcome: outcome
        ? {
            execution: outcome.execution,
            evaluation: outcome.evaluation,
            score: outcome.score,
            maxScore: outcome.maxScore,
            cleanup: outcome.cleanup,
          }
        : null,
    };
  };
  for (const id of new Set(request.runs)) {
    const trials = store.trialsByRun(id);
    const contexts = trials.map((t) => context(t, id)).filter((c) => c !== null);
    if (
      contexts.length ||
      (!trials.length &&
        !request.tasks.length &&
        !request.methods.length &&
        !request.validOnly &&
        !request.outcome)
    )
      add(id, contexts);
    else if (!store.getRun(id)) throw new NotFoundError(`Run ${id} not found`);
  }
  const trials = new Map<string, Trial>();
  for (const id of new Set(request.trials)) {
    const trial = store.getTrial(id);
    if (!trial) throw new NotFoundError(`Trial ${id} not found`);
    trials.set(id, trial);
  }
  if (request.reportRevision !== undefined) {
    const jobId = request.jobs[0] as string;
    const report = store.reports(jobId).find((r) => r.revision === request.reportRevision);
    if (!report)
      throw new NotFoundError(`Job ${jobId} has no report revision ${request.reportRevision}`);
    for (const entry of report.methods.flatMap((m) => m.entries)) {
      if (!entry.solveRunId) continue;
      const trial = store.getTrial(entry.trial);
      if (!trial)
        throw new NotFoundError(`Trial ${entry.trial} of report ${report.revision} not found`);
      const adopted = adoptedOutcome(trial, entry.solveRunId, entry.verifyRunId);
      if (adopted === undefined)
        throw new UserError(
          `report ${report.revision} adopted Runs of trial ${trial.id} that it no longer records; the evidence is gone`,
        );
      // The same Runs may have been judged again since (consolidation reclassifies in place); the
      // export must carry the verdict this revision published, or refuse.
      if (
        (adopted?.evaluation ?? "pending") !== entry.evaluation ||
        (adopted?.failure ?? undefined) !== entry.failure ||
        (adopted ? metricValue(adopted, report.metric) : null) !== entry.value
      )
        throw new UserError(
          `trial ${trial.id} was judged again after report ${report.revision}; that revision's verdict can no longer be exported`,
        );
      const ctx = context(trial, entry.solveRunId, adopted);
      if (ctx) add(entry.solveRunId, [ctx]);
    }
  } else
    for (const id of new Set(request.jobs)) {
      if (!store.getJob(id)) throw new NotFoundError(`Job ${id} not found`);
      for (const trial of store.trials(id)) trials.set(trial.id, trial);
    }
  for (const trial of trials.values()) {
    if (!trial.solveRunId) {
      if (matches(trial, trial.outcome)) throw new UserError(`Trial ${trial.id} has no solve Run`);
      continue;
    }
    const ctx = context(trial, trial.solveRunId);
    if (ctx) add(trial.solveRunId, [ctx]);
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
