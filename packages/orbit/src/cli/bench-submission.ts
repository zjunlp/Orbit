import type { Command } from "commander";
import { ApiError, type OrbitClient } from "../client/index.ts";
import {
  type BenchJobDetail,
  BenchJobSubmission,
  BenchSubmissionRequestId,
  Folder,
  isTerminal,
  RunSubmissionFailure,
  trialRunIds,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { readBounded } from "./task-file.ts";

const MAX_SUBMISSION_BYTES = 1024 * 1024;

export async function readBenchSubmission(
  file: string,
  input: AsyncIterable<Buffer> = process.stdin,
) {
  let bytes: Buffer;
  if (file !== "-") bytes = readBounded(file, MAX_SUBMISSION_BYTES);
  else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      if (size > MAX_SUBMISSION_BYTES)
        throw new Error(`Benchmark submission exceeds ${MAX_SUBMISSION_BYTES} bytes`);
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  }
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const normalized = BenchJobSubmission.parse(raw);
  for (const key of Object.keys(raw as object)) {
    if (!Object.hasOwn(normalized, key)) throw new Error(`Unknown submission field: ${key}`);
  }
  return normalized;
}

/** Read-only completion barrier; retained attempts and scorings also own resources. */
export async function waitForBench(
  client: OrbitClient,
  id: string,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1000)),
): Promise<BenchJobDetail> {
  async function read<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        const transient =
          (error instanceof TypeError && error.message === "fetch failed") ||
          (error instanceof Error && error.name === "TimeoutError") ||
          (error instanceof ApiError &&
            (error.status === 408 || error.status === 429 || error.status >= 500));
        if (!transient || attempt >= 4) throw error;
        await pause();
      }
    }
  }
  for (;;) {
    const detail = await read(() => client.benchJob(id));
    if (detail.job.state !== "running") {
      const ids = [...new Set(detail.trials.flatMap(trialRunIds))];
      const runs = await Promise.all(ids.map((runId) => read(() => client.get(runId))));
      const failed = runs.filter((run) => run.cleanup === "failed");
      if (failed.length)
        throw new Error(
          `Benchmark job ${id} cleanup failed for Run(s): ${failed.map((run) => run.id).join(", ")}; resources may still be held`,
        );
      if (
        detail.trials.every(
          (trial) => trial.state === "done" && trial.outcome?.cleanup !== "pending",
        ) &&
        runs.every(
          (run) =>
            isTerminal(run.state) &&
            run.cleanup === "done" &&
            (!run.lease || run.lease.state === "released"),
        )
      )
        return detail;
    }
    await pause();
  }
}

function printCompleted(detail: BenchJobDetail, json: boolean) {
  console.log(json ? JSON.stringify(detail, null, 2) : `${detail.job.id}  ${detail.job.state}`);
  const succeeded =
    detail.job.state === "done" &&
    detail.trials.every(
      (trial) =>
        trial.outcome?.evaluation === "valid" &&
        ["succeeded", "skipped"].includes(trial.outcome.execution),
    );
  if (!succeeded) process.exitCode = 1;
}

function printFailure(error: unknown, submitting: boolean, json: boolean) {
  if (!json) throw error;
  const status = error instanceof ApiError ? error.status : undefined;
  const rejected =
    !submitting || (status !== undefined && status >= 400 && status < 500 && status !== 408);
  console.log(
    JSON.stringify(
      RunSubmissionFailure.parse({
        error: {
          kind: rejected ? "rejected" : "uncertain",
          message: error instanceof Error ? error.message : String(error),
          ...(status === undefined ? {} : { status }),
        },
      }),
    ),
  );
  process.exitCode = 1;
}

export function registerBenchSubmission(bench: Command, client: () => Promise<OrbitClient>) {
  bench
    .command("info <benchmark>")
    .description("read benchmark tasks, capabilities and public problem data")
    .option("--json", "print JSON")
    .action(async (name: string) => {
      console.log(JSON.stringify(await (await client()).benchInfo(name), null, 2));
    });
  bench
    .command("submit <file>")
    .description("submit a benchmark evaluation JSON file (- reads stdin)")
    .option("-f, --folder <path>", "file the evaluation and its runs in this logical folder")
    .option("--request-id <uuid>", "recoverable identity; retry only with identical inputs")
    .option("--plan", "normalize and fingerprint the submission without contacting the daemon")
    .option("-w, --wait", "wait for evaluation and confirmed resource cleanup")
    .option("--json", "print JSON")
    .action(
      async (
        file: string,
        options: {
          folder?: string;
          requestId?: string;
          plan?: boolean;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        let submitting = false;
        try {
          const { requestId: embeddedId, ...body } = await readBenchSubmission(file);
          const requestId =
            options.requestId === undefined
              ? embeddedId
              : BenchSubmissionRequestId.parse(options.requestId);
          if (embeddedId && requestId !== embeddedId)
            throw new Error("--request-id conflicts with the JSON requestId");
          const folder = Folder.parse(options.folder ?? "");
          // HTTP fingerprints its received body before defaults. Always send this normalized body,
          // so omitted and explicit defaults have identical CLI plans and actual submission digests.
          const plan = { body, folder, payloadDigest: contentDigest({ body, folder }) };
          if (options.plan) {
            if (options.wait) throw new Error("--plan cannot be combined with --wait");
            console.log(JSON.stringify(plan, null, 2));
            return;
          }
          const c = await client();
          submitting = true;
          const job = await c.benchSubmit({ ...body, ...(requestId ? { requestId } : {}) }, folder);
          submitting = false;
          if (options.wait) {
            console.error(`submitted ${job.id}; waiting for evaluation and cleanup`);
            printCompleted(await waitForBench(c, job.id), Boolean(options.json));
          } else {
            console.log(options.json ? JSON.stringify(job, null, 2) : `${job.id}  ${job.state}`);
          }
        } catch (error) {
          printFailure(error, submitting, Boolean(options.json));
        }
      },
    );

  bench
    .command("wait <job>")
    .description("wait for a benchmark evaluation and all retained runs to release resources")
    .option("--json", "print the complete evaluation detail, including unsuccessful trials")
    .action(async (id: string, options: { json?: boolean }) => {
      try {
        printCompleted(await waitForBench(await client(), id), Boolean(options.json));
      } catch (error) {
        printFailure(error, false, Boolean(options.json));
      }
    });
}
