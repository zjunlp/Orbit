import type { Command } from "commander";
import { ApiError, type OrbitClient, submissionRejected } from "../client/index.ts";
import {
  type BenchJob,
  type BenchJobDetail,
  type BenchJobPoll,
  BenchJobSubmission,
  type BenchJobSubmissionInput,
  BenchSubmissionRequestId,
  BenchWaitFailure,
  benchWaitIssue,
  CHECK_AGENT_VERSION,
  CHECK_BENCHMARK_CONTENT,
  CHECK_EXPECTED_IDENTITIES,
  CHECK_SCHEDULING_STRUCTURE,
  Folder,
  type Health,
  MethodAgent,
  ProfileName,
  RunCompletion,
  RunSubmissionFailure,
  sampleLabel,
  trialRunIds,
} from "../contracts/index.ts";
import { contentDigest } from "../lib/content-digest.ts";
import { formatEvaluation, formatWaitSummary } from "./bench-format.ts";
import { checkInput, parseInput } from "./options.ts";
import { parseJson, readBounded } from "./task-file.ts";

/** Refuse a version-pinned method on a daemon that would run its default CLI instead. */
export function requireAgentVersionChecks(health: Health): void {
  if (!health.checks?.includes(CHECK_AGENT_VERSION))
    throw new Error(
      `the daemon (orbit ${health.version}) does not honour agentVersion; upgrade it and retry. Nothing was submitted`,
    );
}

/** Refuse a pinned submission to a daemon that would not check the pin (older daemons drop it). */
export function requireStructureChecks(health: Health): void {
  if (!health.checks?.includes(CHECK_SCHEDULING_STRUCTURE))
    throw new Error("daemon does not support scheduling structure. Nothing was submitted");
}

export function requireIdentityChecks(health: Health): void {
  if (!health.checks?.includes(CHECK_EXPECTED_IDENTITIES))
    throw new Error(
      `the daemon (orbit ${health.version}) does not check --expect-identity; upgrade it and retry. Nothing was submitted`,
    );
}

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
  const raw = parseJson("bench submit", bytes);
  const normalized = parseInput(BenchJobSubmission, raw, "bench submit");
  for (const key of Object.keys(raw as object)) {
    if (!Object.hasOwn(normalized, key)) throw new Error("bench submit: unknown submission field");
  }
  return normalized;
}

/** Read-only completion barrier; retained attempts and scorings also own resources. */
export async function waitForBench(
  client: OrbitClient,
  id: string,
  pause: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1000)),
  display?: "table",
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
  async function legacyPoll(detail: BenchJobDetail): Promise<BenchJobPoll> {
    if (detail.job.id !== id) throw new Error("The daemon returned a different evaluation.");
    if (detail.job.state === "running") return { status: "pending", jobId: id };
    const ids = [...new Set(detail.trials.flatMap(trialRunIds))];
    const runs: RunCompletion[] = [];
    const limit = 8;
    for (let i = 0; i < ids.length; i += limit) {
      const batch = await Promise.all(
        ids.slice(i, i + limit).map(async (runId) => {
          const run = await read(() => client.get(runId));
          if (run.id !== runId) throw new Error("The daemon returned a different Run.");
          return RunCompletion.parse(run);
        }),
      );
      runs.push(...batch);
    }
    return benchWaitIssue(id, detail.trials, runs) ?? { status: "ready", detail };
  }
  for (;;) {
    const result = await read(() => client.benchJobPoll(id, display));
    const poll = "status" in result ? result : await legacyPoll(result);
    const received = poll.status === "ready" ? poll.detail.job.id : poll.jobId;
    if (received !== id) throw new Error("The daemon returned a different evaluation.");
    if (poll.status === "ready") return poll.detail;
    if (poll.status === "cleanup_failed")
      throw new Error(
        `Benchmark job ${id} cleanup failed for Run(s): ${poll.runs.join(", ")}. Resources may still be held.\nInspect cleanup and the lease with orbit show ${poll.runs[0]}`,
      );
    await pause();
  }
}

async function waitAndPrint(client: OrbitClient, id: string, json: boolean) {
  const detail = await waitForBench(client, id, undefined, json ? undefined : "table");
  console.log(json ? JSON.stringify(detail, null, 2) : `${detail.job.id}  ${detail.job.state}`);
  const done = detail.job.state === "done";
  const issue =
    done &&
    detail.trials.find(
      (trial) =>
        trial.outcome?.evaluation !== "valid" ||
        !["succeeded", "skipped"].includes(trial.outcome.execution),
    );
  if (!done || issue) process.exitCode = 1;
  else if (!json && process.stderr.isTTY) console.error(formatWaitSummary(detail));
  if (issue && !json)
    console.error(
      `Trial ${issue.task}/${issue.method}#${sampleLabel(issue)} · execution ${issue.outcome?.execution ?? "-"} · evaluation ${formatEvaluation(issue.outcome)}\nInspect with orbit bench show ${detail.job.id}`,
    );
}

type SubmissionStage = "preparing" | "submitting" | { jobId: string; requestId?: string };

function printFailure(error: unknown, stage: SubmissionStage, json: boolean) {
  const message = error instanceof Error ? error.message : String(error);
  if (!json) {
    if (typeof stage === "object") {
      const request = stage.requestId ? `Request ${stage.requestId}. ` : "";
      const next =
        error instanceof ApiError && error.status === 404
          ? "Check retained job IDs with orbit bench jobs"
          : `Resume waiting with orbit bench wait ${stage.jobId}`;
      throw new Error(`${message}\n${request}${next}`, { cause: error });
    }
    throw error;
  }
  const status = error instanceof ApiError ? error.status : undefined;
  if (typeof stage === "object") {
    console.log(
      JSON.stringify(
        BenchWaitFailure.parse({
          error: { kind: "wait_failed", ...stage, message, status },
        }),
      ),
    );
  } else {
    const rejected = stage === "preparing" || submissionRejected(status);
    console.log(
      JSON.stringify(
        RunSubmissionFailure.parse({
          error: { kind: rejected ? "rejected" : "uncertain", message, status },
        }),
      ),
    );
  }
  process.exitCode = 1;
}

export async function submitBenchJob(
  client: OrbitClient,
  body: BenchJobSubmissionInput,
  { folder, json }: { folder?: string; json?: boolean },
) {
  try {
    return await client.benchSubmit(body, folder);
  } catch (error) {
    if (json || (error instanceof ApiError && submissionRejected(error.status))) throw error;
    const lookup = body.requestId ? `orbit bench submission ${body.requestId}` : "orbit bench jobs";
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nCheck whether the evaluation was created.\n  ${lookup}`, {
      cause: error,
    });
  }
}

export async function waitForSubmitted(
  client: OrbitClient,
  job: BenchJob,
  requestId: string | undefined,
  json: boolean,
) {
  console.error(`submitted ${job.id}; waiting for evaluation and cleanup`);
  try {
    await waitAndPrint(client, job.id, json);
  } catch (error) {
    printFailure(error, { jobId: job.id, requestId: job.submission?.requestId ?? requestId }, json);
  }
}

export function registerBenchSubmission(bench: Command, client: () => Promise<OrbitClient>) {
  bench
    .command("info <benchmark>")
    .description("read benchmark tasks, capabilities and public problem data")
    .option("--method <agent>", "include per-task method restrictions in the catalog")
    .option("--json", "print JSON")
    .action(async (name: string, options: { method?: string }) => {
      checkInput(ProfileName, name, "benchmark");
      const agent = parseInput(MethodAgent.optional(), options.method, "--method");
      console.log(JSON.stringify(await (await client()).benchInfo(name, agent), null, 2));
    });
  bench
    .command("submit <file>")
    .description("submit a benchmark evaluation JSON file (- reads stdin)")
    .option("-f, --folder <path>", "file the evaluation and its runs in this logical folder")
    .option("--request-id <uuid>", "recoverable identity; retry only with identical inputs")
    .option("--check", "check the selected tasks and methods on the daemon without creating a job")
    .option("--plan", "normalize and fingerprint the submission without contacting the daemon")
    .option("-w, --wait", "wait for evaluation and confirmed resource cleanup")
    .option("--json", "print JSON")
    .action(
      async (
        file: string,
        options: {
          folder?: string;
          requestId?: string;
          check?: boolean;
          plan?: boolean;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        let stage: SubmissionStage = "preparing";
        try {
          if (options.check && (options.plan || options.wait))
            throw new Error("--check cannot be combined with --plan or --wait");
          if (options.plan && options.wait)
            throw new Error("--plan cannot be combined with --wait");
          const cliId = parseInput(
            BenchSubmissionRequestId.optional(),
            options.requestId,
            "--request-id",
          );
          const folder = parseInput(Folder, options.folder ?? "", "--folder");
          const { requestId: embeddedId, ...body } = await readBenchSubmission(file);
          const requestId = cliId ?? embeddedId;
          if (embeddedId && requestId !== embeddedId)
            throw new Error("--request-id conflicts with the JSON requestId");
          // HTTP fingerprints its received body before defaults. Always send this normalized body,
          // so omitted and explicit defaults have identical CLI plans and actual submission digests.
          const pinned = !!Object.keys(body.expectedIdentities ?? {}).length;
          const versioned = body.methods.some((m) => m.agentVersion);
          const enforcedChecks = [
            ...(pinned ? [CHECK_EXPECTED_IDENTITIES] : []),
            ...(body.expectedBenchmarkContentDigest ? [CHECK_BENCHMARK_CONTENT] : []),
            ...(versioned ? [CHECK_AGENT_VERSION] : []),
            ...(body.workload?.structure ? [CHECK_SCHEDULING_STRUCTURE] : []),
          ];
          if (options.plan) {
            const plan = {
              body,
              folder,
              payloadDigest: contentDigest({ body, folder }),
              ...(enforcedChecks.length && { enforcedChecks }),
            };
            console.log(JSON.stringify(plan, null, 2));
            return;
          }
          const c = await client();
          if (enforcedChecks.length) {
            const health = await c.health();
            if (pinned) requireIdentityChecks(health);
            if (body.workload?.structure) requireStructureChecks(health);
            if (versioned) requireAgentVersionChecks(health);
            if (
              body.expectedBenchmarkContentDigest &&
              !health.checks?.includes(CHECK_BENCHMARK_CONTENT)
            )
              throw new Error(
                "daemon cannot check pinned benchmark content; upgrade it before submitting",
              );
          }
          if (options.check) {
            const result = await c.benchCheck(body, folder);
            console.log(
              options.json
                ? JSON.stringify(result, null, 2)
                : `${result.benchmark}: ${result.tasks.length} task(s) passed submission checks. No job created.`,
            );
            return;
          }
          stage = "submitting";
          const job = await submitBenchJob(
            c,
            { ...body, ...(requestId ? { requestId } : {}) },
            { folder, json: options.json },
          );
          if (options.wait) return waitForSubmitted(c, job, requestId, Boolean(options.json));
          console.log(options.json ? JSON.stringify(job, null, 2) : `${job.id}  ${job.state}`);
        } catch (error) {
          printFailure(error, stage, Boolean(options.json));
        }
      },
    );

  bench
    .command("wait <job>")
    .description("wait for a benchmark evaluation and all retained runs to release resources")
    .option("--json", "print the complete evaluation detail, including unsuccessful trials")
    .action(async (id: string, options: { json?: boolean }) => {
      try {
        await waitAndPrint(await client(), id, Boolean(options.json));
      } catch (error) {
        printFailure(error, { jobId: id }, Boolean(options.json));
      }
    });
}
