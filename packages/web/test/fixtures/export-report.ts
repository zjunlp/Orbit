import { BenchReport } from "@zjunlp/orbit/contracts";
import { conversationJob } from "./conversation.ts";

export function exportReport(): BenchReport {
  const { job, trials } = conversationJob();
  return BenchReport.parse({
    jobId: job.id,
    revision: 1,
    reason: "finished",
    createdAt: job.createdAt,
    planDigest: "a".repeat(64),
    aggregator: "mean",
    metric: "score",
    official: null,
    methods: [
      {
        method: "empty",
        valid: 2,
        planned: 2,
        completed: 2,
        invalid: 0,
        unknown: 0,
        missing: 0,
        failures: {},
        orbit: { mean: 0, tasks: 2, trials: 2, se: 0, ci: [0, 0] },
        official: null,
        entries: trials.map((trial) => ({
          trial: trial.id,
          sample: `${trial.task}#${trial.seed}`,
          task: trial.task,
          seed: trial.seed,
          solveRunId: trial.solveRunId,
          verifyRunId: trial.verifyRunId,
          evaluation: "valid",
          value: 0,
        })),
      },
    ],
  });
}
