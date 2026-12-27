import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { Command } from "commander";
import { BenchSubmissionProtocolError, type OrbitClient } from "../client/index.ts";
import {
  type BenchJob,
  BenchSubmissionRequestId,
  CHECK_BENCHMARK_CONTENT,
  ExperimentConfig,
  type ExperimentJob,
  ExperimentRerunFailure,
  Folder,
  inFolder,
  isAgentMethod,
} from "../contracts/index.ts";
import { shellQuote } from "../contracts/naming.ts";
import { contentDigest } from "../lib/content-digest.ts";
import type { Print } from "./auth.ts";
import { benchJobPages } from "./bench-jobs.ts";
import {
  checkSubmissionFields,
  requireAgentVersionChecks,
  requireIdentityChecks,
  requireStructureChecks,
} from "./bench-submission.ts";
import { collect, outputFile, parseInput, prepareOutputFile } from "./options.ts";
import { decodeText, readInput } from "./task-file.ts";

const HEADER =
  "# Orbit experiment config: what these evaluations ran with and how to rerun them.\n# Rerun on a node with the same registrations: orbit bench rerun <file> [--check]\n";

export function formatExperiment(config: ExperimentConfig): string {
  const lines: string[] = [];
  for (const j of config.jobs) {
    const b = j.benchmark;
    lines.push(
      `${j.id}${j.name ? ` · ${j.name}` : ""} · ${j.state}`,
      `  benchmark ${b.registration}${b.identity ? ` (${b.identity.id}${b.identity.version ? ` ${b.identity.version}` : ""}${b.identity.variant ? ` ${b.identity.variant}` : ""})` : ""}${b.contentDigest ? ` content ${b.contentDigest.slice(7, 19)}` : ""}`,
      ...j.datasets.map(
        (d) =>
          `  dataset ${d.name ?? d.path}${d.version ? `@${d.version}` : ""} (${d.usedBy.join(", ")})`,
      ),
      `  tasks ${j.tasks.count}${j.tasks.seeds ? ` × ${j.tasks.seeds} seed(s)` : ""}${j.tasks.samplePlanItems ? ` · ${j.tasks.samplePlanItems} planned samples` : ""}`,
      ...j.methods.map(
        (m) =>
          `  method ${m.name}: ${m.agent}${m.agentVersion ? `@${m.agentVersion}` : ""}${m.pinned ? " (pinned)" : ""}${m.model ? ` · ${m.model}` : ""}${m.effort ? ` · ${m.effort}` : ""}${m.revision ? ` · rev ${m.revision}` : ""}`,
      ),
      ...j.warnings.map((w) => `  warning: ${w}`),
    );
  }
  lines.push("Setup on another node:", ...config.setup.map((s) => `  ${s}`));
  return lines.join("\n");
}

export async function readExperiment(file: string): Promise<ExperimentConfig> {
  const { parse } = await import("yaml");
  const text = decodeText("bench rerun", await readInput(file, "Experiment config"));
  const raw = parse(text, { prettyErrors: false });
  const config = parseInput(ExperimentConfig, raw, "bench rerun");
  for (const [i, job] of config.jobs.entries())
    checkSubmissionFields(raw.jobs[i].rerun, job.rerun, `bench rerun job ${i + 1}`);
  return config;
}

/** Strict replay requires every evaluated method to have an exact identity. */
export function rerunBody(job: ExperimentJob, strict: boolean, requestId: string = randomUUID()) {
  const identities: Record<string, string> = {};
  if (strict) {
    for (const method of job.rerun.methods.filter(isAgentMethod)) {
      const original = job.methods.find((m) => m.name === method.name);
      if (!original?.identity?.exact || original.agent !== method.agent)
        throw new Error(
          `${job.id}/${method.name}: strict rerun requires an exact identity for ${method.agent}`,
        );
      identities[method.name] = original.identity.digest;
    }
  }
  return {
    ...job.rerun,
    requestId,
    ...(Object.keys(identities).length ? { expectedIdentities: identities } : {}),
  };
}

/** UUIDv8: one stable request per source job in this invocation, including after a lost reply. */
function rerunRequestId(batch: string, source: string) {
  const hex = contentDigest({ batch, source }).slice(7);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function submitReruns(
  c: OrbitClient,
  requests: { source: string; body: ReturnType<typeof rerunBody> }[],
  folder: string,
  resume: string,
  recovering: boolean,
  json: boolean | undefined,
  print: Print,
) {
  const results: BenchJob[] = [];
  const lines: string[] = [];
  const receipts = requests.map(({ source, body }) => ({ source, requestId: body.requestId }));
  // Probe lookup support before a legacy daemon could ignore the request ID.
  if (!recovering && receipts[0]) {
    const { job } = await c.benchSubmission(receipts[0].requestId);
    if (job) throw new BenchSubmissionProtocolError(job);
  }
  console.error(`If interrupted, recover this rerun with --resume ${resume}`);
  for (const { source, body } of requests) {
    const { requestId, ...spec } = body;
    try {
      const prior = recovering ? (await c.benchSubmission(requestId)).job : null;
      const created = prior ?? (await c.benchSubmit(body, folder));
      if (
        created.submission?.requestId !== requestId ||
        created.submission.payloadDigest !== contentDigest({ body: spec, folder })
      )
        throw new BenchSubmissionProtocolError(created);
      results.push(created);
      lines.push(`${source} → ${created.id}  ${created.state}  request ${requestId}`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const invalid = cause instanceof BenchSubmissionProtocolError;
      const accepted = results.map((job, i) => ({ ...receipts[i], jobId: job.id }));
      const remaining = receipts.slice(results.length + 1);
      const failure = ExperimentRerunFailure.parse({
        error: { source, requestId, message, ...(invalid && { jobId: cause.jobId }) },
        accepted,
        remaining,
        resume: invalid ? null : resume,
      });
      if (invalid) console.error(`${message} Do not resume this batch.`);
      print(json, failure, () =>
        [
          ...lines,
          `${source}: ${message}\nCheck with orbit bench submission ${requestId}.`,
          ...remaining.map((r) => `${r.source}: remaining request ${r.requestId}`),
          ...(invalid ? [] : [`Repeat the same command with --resume ${resume}`]),
        ].join("\n"),
      );
      process.exitCode = 1;
      return;
    }
  }
  print(json, results, () => lines.join("\n"));
}

/** The export endpoint uses a GET query. Keep each request below common URL limits. */
async function exportExperiment(c: OrbitClient, ids: string[]) {
  const batches: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const id of new Set(ids)) {
    const length = encodeURIComponent(id).length + 5;
    if (!size || size + length > 6000) {
      batch = [];
      batches.push(batch);
      size = 0;
    }
    batch.push(id);
    size += length;
  }
  let config: ExperimentConfig | undefined;
  const setup = new Set<string>();
  for (const group of batches) {
    const part = await c.benchExperimentConfig(group);
    if (config) config.jobs.push(...part.jobs);
    else config = part;
    for (const command of part.setup) {
      // Keep the shared rerun instruction last.
      setup.delete(command);
      setup.add(command);
    }
  }
  if (!config) throw new Error("no jobs in the selected folder");
  return { ...config, setup: [...setup] };
}

export function registerExperiment(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  bench
    .command("export-config [jobs...]")
    .description(
      "export what evaluations ran with (benchmark, dataset versions, tasks, Agent releases) and how to rerun them",
    )
    .option("-f, --folder <path>", "every job filed in this folder (subfolders included)")
    .option(
      "-o, --output <file>",
      "write to a file (.yaml/.yml or .json) instead of stdout",
      outputFile,
    )
    .option("--format <format>", "yaml (default), json or text", "yaml")
    .option("--json", "same as --format json")
    .action(
      async (
        ids: string[],
        o: { folder?: string; output?: string; format: string; json?: boolean },
      ) => {
        if (!["yaml", "json", "text"].includes(o.format))
          throw new Error("--format must be yaml, json or text");
        const format = o.json
          ? "json"
          : o.output && extname(o.output) === ".json"
            ? "json"
            : o.format;
        const folder = o.folder ? Folder.parse(o.folder.replace(/\/+$/, "")) : undefined;
        if (!ids.length && folder === undefined)
          throw new Error("name jobs (orbit bench jobs) or --folder");
        using scope = new DisposableStack();
        const save = prepareOutputFile(scope, o.output, "replace");
        const c = await client();
        if (folder !== undefined) {
          for await (const page of benchJobPages(c, { limit: 1000 }))
            for (const job of page.jobs) if (inFolder(job.folder, folder)) ids.push(job.id);
        }
        const config = await exportExperiment(c, ids);
        const text =
          format === "json"
            ? `${JSON.stringify(config, null, 2)}\n`
            : format === "text"
              ? `${formatExperiment(config)}\n`
              : HEADER + (await import("yaml")).stringify(config, { lineWidth: 0 });
        if (!save || o.output === undefined) {
          process.stdout.write(text);
          return;
        }
        await save(text);
        const warnings = config.jobs.reduce((sum, job) => sum + job.warnings.length, 0);
        console.error(`Wrote ${o.output} · jobs ${config.jobs.length} · warnings ${warnings}`);
        if (format !== "text") {
          const file = o.output.startsWith("-") ? `./${o.output}` : o.output;
          console.error(shellQuote(["orbit", "bench", "rerun", file, "--check"]));
        }
      },
    );

  bench
    .command("rerun <file>")
    .description(
      "submit a new batch from an experiment config (- reads stdin). Preview with --check",
    )
    .option("--job <id>", "only these exported jobs (repeatable)", collect, [])
    .option(
      "--strict",
      "require exact method identities (CLI bytes and endpoint). Preview with --check",
    )
    .option("--check", "check tasks, methods and pins on the daemon without creating jobs")
    .option(
      "--resume <token>",
      "recover this batch using the original rerun inputs and request IDs",
    )
    .option("-f, --folder <path>", "file the new evaluations in this folder")
    .option("--json", "print JSON")
    .action(
      async (
        file: string,
        o: {
          job: string[];
          strict?: boolean;
          check?: boolean;
          folder?: string;
          json?: boolean;
          resume?: string;
        },
      ) => {
        if (o.resume !== undefined && o.check)
          throw new Error("--resume cannot be combined with --check");
        const folder = Folder.parse(o.folder ?? "");
        const batch = BenchSubmissionRequestId.parse(
          o.resume === undefined ? randomUUID() : o.resume.split(".")[0],
        );
        const config = await readExperiment(file);
        const requested = new Set(o.job);
        const jobs = requested.size ? config.jobs.filter((j) => requested.has(j.id)) : config.jobs;
        const selected = new Set(jobs.map((j) => j.id));
        const missing = o.job.filter((id) => !selected.has(id));
        if (missing.length) throw new Error(`no exported job matches ${missing.join(", ")}`);
        if (selected.size !== jobs.length) throw new Error("duplicate exported job ID");
        const requests = jobs.map((job) => ({
          source: job.id,
          body: rerunBody(job, Boolean(o.strict), rerunRequestId(batch, job.id)),
        }));
        const resume = `${batch}.${contentDigest({ folder, requests, strict: Boolean(o.strict) }).slice(7)}`;
        if (o.resume !== undefined && o.resume !== resume)
          throw new Error("--resume requires the original selected jobs, settings and folder");
        const c = await client();
        const health = await c.health();
        for (const { body } of requests) {
          if (body.methods.some((m) => m.agentVersion)) requireAgentVersionChecks(health);
          if (body.expectedIdentities) requireIdentityChecks(health);
          if (body.workload?.structure) requireStructureChecks(health);
          if (
            body.expectedBenchmarkContentDigest &&
            !health.checks?.includes(CHECK_BENCHMARK_CONTENT)
          )
            throw new Error("the daemon cannot check pinned benchmark content; upgrade it first");
        }
        if (o.check || (!o.resume && requests.length > 1)) {
          const results = [];
          const lines: string[] = [];
          for (const { source, body } of requests) {
            const r = await c.benchCheck(body, folder).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              throw new Error(`${source}: ${message}. No job submitted.`, { cause: error });
            });
            if (!o.check) continue;
            results.push(r);
            lines.push(
              `${source}: ${r.benchmark}, ${r.tasks.length} task(s) pass submission checks`,
            );
          }
          if (o.check)
            return print(o.json, results, () => [...lines, "No job created."].join("\n"));
        }
        await submitReruns(c, requests, folder, resume, Boolean(o.resume), o.json, print);
      },
    );
}
