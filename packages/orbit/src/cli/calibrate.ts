// `orbit bench calibrate`: ask the daemon for a calibration job (design §7.7) and wait for its
// report. The daemon samples tasks, runs the calibration methods, rescores from saved evidence and
// judges the job; the CLI only prints the report it reads back.
import { randomUUID } from "node:crypto";
import { ApiError, type OrbitClient, submissionRejected } from "../client/index.ts";
import {
  type BenchJob,
  type BenchJobDetail,
  type CalibrationReport,
  CalibrationRequest,
  type CalibrationRequestInput,
} from "../contracts/index.ts";
import { parseInput } from "./options.ts";

type WithoutBenchmark<T> = T extends unknown ? Omit<T, "benchmark"> : never;
export type CalibrateOptions = WithoutBenchmark<CalibrationRequestInput> & {
  waitMin: number;
  progress?: (text: string) => void;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function calibrate(
  client: () => Promise<OrbitClient>,
  benchmark: string,
  { waitMin, progress, ...request }: CalibrateOptions,
): Promise<CalibrationReport> {
  const [standard, policy] = CalibrationRequest.options;
  const body = parseInput(
    "policyRef" in request ? policy : standard,
    {
      benchmark,
      ...request,
      requestId: request.requestId ?? randomUUID(),
    },
    "bench calibrate",
    {
      seeds: "--seeds",
      sample: "--sample",
      budgetMin: "--budget",
      samplePlan: "--sample-plan",
      policyRef: "--policy",
      requestId: "--request-id",
    },
  );
  const c = await client();
  progress?.(`Calibration request ${body.requestId}`);
  let job: BenchJob;
  try {
    job = await c.benchCalibrate(body);
  } catch (error) {
    if (error instanceof ApiError && submissionRejected(error.status)) {
      if (progress) throw error;
      throw new Error(`${error.message}\nCalibration request ${body.requestId}`, { cause: error });
    }
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nCalibration request ${body.requestId}. Check with orbit bench submission ${body.requestId}; retry the same inputs with --request-id ${body.requestId}.`,
      { cause: error },
    );
  }
  for (const warning of job.policyWarnings ?? []) progress?.(`Warning: ${warning}`);
  const deadline = Date.now() + waitMin * 60_000;
  let phase = "";
  let pollRunningJob = false;
  for (;;) {
    if (phase) {
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        throw new Error(
          `calibration job ${job.id} did not finish in time. Check progress with \`orbit bench show ${job.id}\`.`,
        );
      await sleep(Math.min(3000, remaining));
    }
    let detail: BenchJobDetail;
    try {
      if (pollRunningJob && (await c.benchJobOnly(job.id)).state === "running") continue;
      detail = await c.benchJob(job.id);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nCalibration job ${job.id}, request ${body.requestId}; inspect it with orbit bench show ${job.id}.`,
        { cause: error },
      );
    }
    const r = detail.calibration;
    if (!r) throw new Error(`job ${job.id} is not a calibration job`);
    // Only ordinary calibrations stay in the same phase for the entire running state.
    pollRunningJob = r.mode !== "policy" && detail.job.state === "running";
    const stage =
      r.phase !== "done" &&
      r.budget?.executionEndedAt &&
      detail.trials.every((t) => t.state === "done")
        ? "cleanup"
        : r.phase;
    if (stage !== phase) {
      phase = stage;
      progress?.(
        phase === "running"
          ? r.mode === "policy"
            ? `job ${job.id}: ${r.samples} frozen episode(s), policy ${r.policyRef}, ${r.budget?.minutes} minute total budget`
            : `job ${job.id}: ${r.tasks.length} task(s) × ${r.methods.join(", ")} × ${r.seeds} seed(s)`
          : phase === "cleanup"
            ? "execution finished; waiting for resource cleanup"
            : phase === "rescoring"
              ? "rescoring from saved evidence"
              : "",
      );
    }
    if (r.phase === "done") return r;
  }
}
