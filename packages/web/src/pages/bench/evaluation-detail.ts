import { api, type BenchJobDetail, type EvaluationRead } from "../../lib/api.ts";
import { useAsync } from "../../lib/use.ts";

export function evaluationProgress({ job, trials }: BenchJobDetail) {
  const counts = { pending: 0, solving: 0, verifying: 0, done: 0 };
  const unconfirmedCleanup: string[] = [];
  let attempts = 0;
  let stopping = false;
  for (const trial of trials) {
    counts[trial.state]++;
    if (trial.state === "done") {
      // Consolidation moves the previous solve's scorings into its archived attempt.
      attempts += 1 + trial.history.length;
      for (const prior of trial.priorAttempts ?? []) attempts += 1 + prior.history.length;
      // A cleanup repair can publish a revision without adding an attempt.
      if (trial.outcome && trial.outcome.cleanup !== "done")
        unconfirmedCleanup.push(trial.id, trial.outcome.cleanup);
    } else if (
      job.state === "cancelled" &&
      (!trial.history.length || trial.history.at(-1)?.automaticRetry)
    ) {
      stopping = true;
    }
  }
  const active = trials.length - counts.done;
  return {
    counts,
    active,
    stopping,
    generation:
      job.reportDue || active
        ? -1
        : unconfirmedCleanup.length
          ? JSON.stringify([attempts, unconfirmedCleanup])
          : attempts,
    busy: job.state === "running" || !!job.reportDue || active > 0,
  };
}

export type EvaluationProgress = ReturnType<typeof evaluationProgress>;

export function evaluationPollMs({ busy }: EvaluationProgress, pinned: boolean) {
  // A saved verdict is immutable. Its retained evidence and the parent job can still change.
  if (pinned) return busy ? 15_000 : 60_000;
  return busy ? 5_000 : 30_000;
}

export function useEvaluationDetail(id: string, pinned: boolean) {
  return useAsync<EvaluationRead & { receivedAt: string; progress: EvaluationProgress }>(
    async (signal, previous) => {
      const detail = await api.refreshJob(id, signal, previous);
      const progress = detail === previous ? previous.progress : evaluationProgress(detail);
      return { ...detail, progress, receivedAt: new Date().toISOString() };
    },
    [id, pinned],
    {
      resetKey: id,
      poll: true,
      pollMs: 5000,
      nextPollMs: (data) => evaluationPollMs(data.progress, pinned),
    },
  );
}
