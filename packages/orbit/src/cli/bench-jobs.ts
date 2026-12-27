// Bench job commands: start a job (`run`), list, inspect, report, cancel, consolidate, rescore,
// remove, measure usage and compare.
import { gzipSync } from "node:zlib";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  BenchJobFilter,
  BenchJobSubmission,
  type BenchJobSubmissionInput,
  type BenchJobSummaryList,
  BenchSubmissionRequestId,
  EpisodeSample,
  Folder,
  Method,
  ScheduleTraceRequest,
  SchedulingWorkload,
} from "../contracts/index.ts";
import { jobDeletionScope } from "../contracts/metrics.ts";
import type { Print } from "./auth.ts";
import {
  formatCompare,
  formatJob,
  formatJobRows,
  formatReport,
  formatUsageTable,
  jobRow,
  suggestFragment,
} from "./bench-format.ts";
import {
  requireAgentVersionChecks,
  requireIdentityChecks,
  requireStructureChecks,
  submitBenchJob,
  waitForSubmitted,
} from "./bench-submission.ts";
import { registerTiming } from "./bench-timing.ts";
import { confirmTyped } from "./confirm.ts";
import { compactTable as table } from "./format.ts";
import {
  agentSelector,
  checkInput,
  collect,
  integer,
  kv,
  num,
  numericOption,
  optionPath,
  parseInput,
} from "./options.ts";
import { parseJson, readJsonFile, readTaskFile } from "./task-file.ts";

/**
 * `name=agent[@version][,key=value...]`; a bare `oracle` / `empty` names itself.
 */
export function parseMethod(text: string): Record<string, string> {
  if (text === "oracle" || text === "empty") return { name: text, agent: text };
  const [head, ...rest] = text.split(",");
  const i = head?.indexOf("=") ?? -1;
  if (!head || i <= 0)
    throw new Error(`--method must be name=agent[@version][,key=value...]: ${text}`);
  const { name: agent, version } = agentSelector(head.slice(i + 1));
  const m: Record<string, string> = { name: head.slice(0, i), agent };
  if (version) m.agentVersion = version;
  const keys = ["auth", "model", "effort", "version", "bundle", "entrypoint", "policyRef"];
  for (const [k, v] of Object.entries(kv(rest, "--method option"))) {
    if (!keys.includes(k)) throw new Error(`unknown --method key ${k} (${keys.join(", ")})`);
    if (k === "version" && version && v !== version)
      throw new Error(`--method ${m.name}: conflicting versions ${version} and ${v}`);
    m[k === "version" ? "agentVersion" : k] = k === "bundle" ? optionPath("--method bundle", v) : v;
  }
  return m;
}

const MAX_JOB_FILE_BYTES = 64 * 1024 * 1024;
const InputMethod = Method.strict();

function jobMethods(flags: string[], file?: string) {
  const methods: BenchJobSubmissionInput["methods"] = [];
  const add = (method: unknown, source: string) => {
    checkInput(InputMethod, method, source);
    methods.push(method);
  };
  for (const flag of flags) add(parseMethod(flag), "--method");
  if (file !== undefined) {
    const rows = readJsonFile("--methods-file", file, MAX_JOB_FILE_BYTES);
    if (!Array.isArray(rows)) throw new Error("--methods-file requires a JSON array of methods");
    for (const [i, row] of rows.entries()) add(row, `--methods-file item ${i + 1}`);
  }
  return methods;
}

export function readSamplePlan(file: string) {
  const plan = readJsonFile("--sample-plan", file, MAX_JOB_FILE_BYTES);
  if (!plan || typeof plan !== "object" || !("items" in plan) || !Array.isArray(plan.items))
    throw new Error("--sample-plan requires a JSON object with an items array");
  // Fail on the first bad sample instead of collecting errors for up to 100,000 items.
  for (const [i, item] of plan.items.entries())
    checkInput(EpisodeSample, item, `--sample-plan item ${i + 1}`);
  return plan;
}

/** Stream cursor pages so folder exports only retain the selected IDs. */
export async function* benchJobPages(
  c: OrbitClient,
  filter: BenchJobFilter,
  requireCursor = true,
  view: "summary" | "full" = "summary",
) {
  let page = await c.benchJobsPage(filter, view);
  if (requireCursor && page.next === undefined)
    throw new Error(
      "This daemon cannot query evaluation history; update or restart Orbit before using history options.",
    );
  yield page;
  const cursors = new Set(filter.before ? [JSON.stringify(filter.before)] : []);
  while (page.next) {
    const cursor = JSON.stringify(page.next);
    if (cursors.has(cursor)) throw new Error("daemon returned a repeated evaluation page cursor");
    cursors.add(cursor);
    page = await c.benchJobsPage({ ...filter, before: page.next }, view);
    if (page.next === undefined)
      throw new Error("Daemon stopped returning evaluation page cursors; retry the history query.");
    yield page;
  }
}

export function registerBenchJobs(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
) {
  bench
    .command("run <benchmark>")
    .description("start a job from a sample plan or task × method × seed")
    .option(
      "-m, --method <spec>",
      "name=agent[@version][,auth=P,model=M,effort=E,version=V,bundle=DIR,entrypoint=E,policyRef=P]; agent: CLI name | external | oracle | empty | policy",
      collect,
      [],
    )
    .option(
      "--methods-file <file>",
      "UTF-8 JSON array of methods (external config/passEnv allowed, max 64 MiB)",
    )
    .option("-t, --task <id>", "task id (repeatable; default: all supported)", collect, [])
    .option(
      "--seeds <n>",
      "legacy repetitions per task × method (default: 1)",
      numericOption("integer", "--seeds"),
    )
    .option(
      "--tasks-file <file>",
      "UTF-8 task IDs; checks adjacent split.json when present; mutually exclusive with --task",
    )
    .option(
      "--sample-plan <file>",
      "frozen UTF-8 C6 sample plan JSON (max 64 MiB); mutually exclusive with --seeds",
    )
    .option(
      "--batch-size <n>",
      "fixed sequential episodes per solve Run (planned C6 only; service RNG continues)",
      integer,
    )
    .option(
      "--timeout <min>",
      "solve timeout per trial in minutes",
      numericOption("number", "--timeout"),
    )
    .option(
      "--workload <json>",
      "declare chain and batch with optional progress, online, solveMs, verifyMs and next",
    )
    .option("--checkpoint <GB>", "save failed solve filesystem and session up to this size", num)
    .option("--option <KEY=VALUE>", "adapter option, e.g. promptLevel=b2 for asi", collect, [])
    .option("-n, --name <name>", "job name")
    .option("-f, --folder <path>", "file the job and its runs in a folder, e.g. rcb/noskills")
    .option(
      "--request-id <uuid>",
      "retry identity; reuse with identical input to recover the same retained job",
    )
    .option(
      "--expect-revision <revision>",
      "require one method to resolve to this exact content revision",
    )
    .option(
      "--expect-bundle-digest <method=sha256>",
      "require this CLI method bundle to match its captured digest (repeatable)",
      collect,
      [],
    )
    .option(
      "--expect-identity <method=sha256:...>",
      "require a method's exact identity (Harness content, dependencies, settings) (repeatable)",
      collect,
      [],
    )
    .option("--expect-tasks-sha256 <hash>", "require --tasks-file to match this SHA-256")
    .option("--parent <revision>", "the method revision these methods were derived from")
    .option("--note <text>", "what changed in these methods")
    .option(
      "--informed-by <trial>",
      "a trial whose failure led to these methods (repeatable)",
      collect,
      [],
    )
    .option("-w, --wait", "wait for evaluation and confirmed resource cleanup")
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        o: {
          parent?: string;
          expectRevision?: string;
          expectBundleDigest: string[];
          expectIdentity: string[];
          expectTasksSha256?: string;
          note?: string;
          informedBy: string[];
          method: string[];
          methodsFile?: string;
          task: string[];
          tasksFile?: string;
          seeds?: number;
          samplePlan?: string;
          batchSize?: number;
          timeout?: number;
          workload?: string;
          checkpoint?: number;
          option: string[];
          name?: string;
          folder?: string;
          requestId?: string;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        if (o.tasksFile !== undefined && o.task.length)
          throw new Error("--tasks-file and --task are mutually exclusive");
        const taskFile = o.tasksFile !== undefined ? readTaskFile(o.tasksFile) : undefined;
        if (
          o.expectTasksSha256 !== undefined &&
          (!/^[a-f0-9]{64}$/.test(o.expectTasksSha256) ||
            taskFile?.tasksFile.sha256 !== o.expectTasksSha256)
        )
          throw new Error("--tasks-file does not match --expect-tasks-sha256");
        if (o.samplePlan !== undefined && o.seeds !== undefined)
          throw new Error("--sample-plan and --seeds are mutually exclusive");
        if (o.batchSize !== undefined && o.samplePlan === undefined)
          throw new Error("--batch-size requires --sample-plan");
        checkInput(Folder, o.folder ?? "", "--folder");
        const samplePlan = o.samplePlan !== undefined ? readSamplePlan(o.samplePlan) : undefined;
        const workload =
          o.workload === undefined
            ? undefined
            : parseInput(SchedulingWorkload, parseJson("--workload", o.workload), "--workload");
        const methods = jobMethods(o.method, o.methodsFile);
        const firstMethod = methods[0];
        if (!firstMethod) throw new Error("give at least one --method (e.g. --method oracle)");
        if (
          o.expectRevision !== undefined &&
          (methods.length !== 1 || !/^[a-f0-9]{12}$/.test(o.expectRevision))
        )
          throw new Error("--expect-revision requires exactly one method and a 12-digit revision");
        const expectedBundleDigests = kv(o.expectBundleDigest, "--expect-bundle-digest");
        for (const [method, digest] of Object.entries(expectedBundleDigests))
          if (!/^[a-f0-9]{64}$/.test(digest))
            throw new Error(`${method}: --expect-bundle-digest requires a 64-digit SHA-256`);
        // Lineage applies to the methods under test, not to the calibration baselines.
        const lineage =
          o.parent || o.note || o.informedBy.length
            ? Object.fromEntries(
                methods
                  .filter((m) => !["oracle", "empty"].includes(m.agent))
                  .map((m) => [
                    m.name,
                    {
                      ...(o.parent ? { parent: o.parent } : {}),
                      ...(o.note ? { note: o.note } : {}),
                      informedBy: o.informedBy,
                    },
                  ]),
              )
            : undefined;
        const expectedIdentities = kv(o.expectIdentity, "--expect-identity");
        const requestId =
          o.requestId === undefined
            ? undefined
            : parseInput(BenchSubmissionRequestId, o.requestId, "--request-id");
        const options = kv(o.option, "--option");
        const body = {
          ...(requestId === undefined ? {} : { requestId }),
          name: o.name,
          ...(workload && { workload }),
          benchmark: name,
          tasks: taskFile?.tasks ?? o.task,
          ...(taskFile
            ? {
                tasksFile: taskFile.tasksFile,
                taskSet:
                  taskFile.tasksFile.frozen?.manifest.files[taskFile.tasksFile.frozen.partition]
                    .taskSet,
              }
            : {}),
          methods,
          ...(o.expectBundleDigest.length ? { expectedBundleDigests } : {}),
          ...(o.expectIdentity.length ? { expectedIdentities } : {}),
          ...(o.expectRevision
            ? { expectedRevisions: { [firstMethod.name]: o.expectRevision } }
            : {}),
          ...(samplePlan
            ? { samplePlan, ...(o.batchSize === undefined ? {} : { batchSize: o.batchSize }) }
            : { seeds: o.seeds }),
          ...(lineage ? { lineage } : {}),
          options,
          timeoutMin: o.timeout,
          checkpoint: o.checkpoint === undefined ? undefined : { maxSizeGB: o.checkpoint },
        };
        checkInput(BenchJobSubmission, body, "bench run", {
          seeds: "--seeds",
          timeoutMin: "--timeout",
          batchSize: "--batch-size",
          "checkpoint.maxSizeGB": "--checkpoint",
        });
        const versioned = methods.some((m) => m.agentVersion);
        const api = await client();
        if (o.expectIdentity.length || workload?.structure || versioned) {
          const health = await api.health();
          if (o.expectIdentity.length) requireIdentityChecks(health);
          if (workload?.structure) requireStructureChecks(health);
          if (versioned) requireAgentVersionChecks(health);
        }
        const job = await submitBenchJob(api, body, o);
        if (o.wait) {
          for (const warning of job.policyWarnings ?? []) console.error(`Warning: ${warning}`);
          return waitForSubmitted(api, job, requestId, Boolean(o.json));
        }
        print(o.json, job, () =>
          [
            `${o.requestId === undefined ? `started ${job.id}` : `evaluation ${job.id} (${job.state})`}: ${job.spec.methods.length} methods × ${job.spec.samplePlan ? `${job.spec.samplePlan.items.length} planned samples` : `${job.spec.tasks.length} tasks × ${job.spec.seeds} seeds`}`,
            ...(job.submission ? [`request ${job.submission.requestId}`] : []),
            ...(job.policyWarnings ?? []).map((warning) => `Warning: ${warning}`),
          ].join("\n"),
        );
      },
    );

  bench
    .command("jobs")
    .description("list jobs with per-method results")
    .option("--search <text>", "search names, IDs, benchmarks and configurations across history")
    .option(
      "--state <state>",
      "running, verifying, done or cancelled. Verifying includes cancelled jobs with pending results",
    )
    .option("--limit <n>", "jobs per page (0–1000)", integer, 200)
    .option("--before <cursor>", "JSON cursor from a previous --page response")
    .option("--all", "read all matching pages")
    .option("--page", "print a JSON page with the next cursor")
    .option("--json", "print JSON")
    .action(
      async (o: {
        search?: string;
        state?: string;
        limit: number;
        before?: string;
        all?: boolean;
        page?: boolean;
        json?: boolean;
      }) => {
        const filter = BenchJobFilter.parse({
          limit: o.limit,
          search: o.search,
          state: o.state,
          before: o.before ? JSON.parse(o.before) : undefined,
        });
        if (o.all && (o.page || o.limit === 0))
          throw new Error("--all requires a positive limit and cannot be combined with --page");
        const c = await client();
        const requireCursor = Boolean(o.all || o.page || o.search || o.state || o.before);
        const view = o.json || o.page ? "full" : "summary";
        const jobs: BenchJobSummaryList["jobs"] = [];
        const rows: string[][] | undefined = o.all && view === "summary" ? [] : undefined;
        let page: BenchJobSummaryList | undefined;
        for await (page of benchJobPages(c, filter, requireCursor, view)) {
          if (rows) rows.push(...page.jobs.map(jobRow));
          else jobs.push(...page.jobs);
          if (!o.all) break;
        }
        print(
          o.json || o.page,
          o.page ? page : jobs,
          () =>
            formatJobRows(rows ?? jobs.map(jobRow)) +
            (page?.next
              ? "\nMore evaluations are available. Use --all or --page to continue."
              : ""),
        );
      },
    );

  bench
    .command("submission <requestId>")
    .description("find the retained job for an exact submission request UUID")
    .option("--json", "print JSON")
    .action(async (value: string, o: { json?: boolean }) => {
      const requestId = BenchSubmissionRequestId.parse(value);
      const result = await (await client()).benchSubmission(requestId);
      print(o.json, result, () =>
        result.job
          ? `${result.job.id}: ${result.job.state}`
          : "No retained job found. The request may still be in flight or its job may have been removed.",
      );
    });

  bench
    .command("show <job>")
    .description("trials of a job with their outcome and runs")
    .option("--job-only", "show the job without loading trials or their summary")
    .option("--json", "print JSON")
    .action(async (id: string, o: { jobOnly?: boolean; json?: boolean }) => {
      const c = await client();
      if (o.jobOnly) {
        const job = await c.benchJobOnly(id);
        print(o.json, { job }, () => `${job.id}: ${job.state}`);
        return;
      }
      const d = await c.benchJob(id, o.json ? undefined : "table");
      print(o.json, d, () => formatJob(d));
    });

  bench
    .command("trace <jobs...>")
    .description("export a read-only schedule snapshot as JSON for Orbit Web")
    .option("--title <title>", "display title")
    .option("--capacity <n>", "annotate the concurrency limit (C)", integer)
    .option("--max-starting <n>", "annotate the simultaneous launch limit (S)", integer)
    .option(
      "--from-ms <ms>",
      "select runs overlapping the window starting at this Unix millisecond",
      integer,
    )
    .option(
      "--to-ms <ms>",
      "select runs overlapping the window ending before this Unix millisecond",
      integer,
    )
    .option("--gzip", "write compact gzip-compressed JSON to standard output")
    .option("--json", "pretty-print JSON (default: compact JSON)")
    .action(
      async (
        jobIds: string[],
        o: Omit<ScheduleTraceRequest, "jobIds"> & { json?: boolean; gzip?: boolean },
      ) => {
        if (o.gzip && (o.json || process.stdout.isTTY))
          throw new Error("Use --gzip with redirected output and without --json.");
        const input = ScheduleTraceRequest.parse({
          fromMs: o.fromMs,
          toMs: o.toMs,
          jobIds,
          title: o.title,
          capacity: o.capacity,
          maxStarting: o.maxStarting,
        });
        const trace = await (await client()).benchScheduleTrace(input);
        if (o.gzip) {
          const data = gzipSync(JSON.stringify(trace), { level: 4 });
          await new Promise<void>((resolve, reject) =>
            process.stdout.write(data, (error) => (error ? reject(error) : resolve())),
          );
          return;
        }
        print(o.json, trace, () => JSON.stringify(trace));
      },
    );

  registerTiming(bench, client, print);

  bench
    .command("report <job>")
    .description(
      "report revisions of a job: planned samples, attempts used, Orbit and official values",
    )
    .option("-r, --revision <n>", "show one revision in full (default: list all)", integer)
    .option("--latest", "show the current report, or null while awaiting publication")
    .option("--json", "print JSON")
    .action(async (id: string, o: { revision?: number; latest?: boolean; json?: boolean }) => {
      if (o.latest && o.revision !== undefined)
        throw new Error("--latest and --revision are mutually exclusive");
      if (o.latest || o.revision !== undefined) {
        const revision = o.revision;
        if (revision !== undefined && revision <= 0)
          throw new Error("--revision must be a positive integer");
        const r = await (await client()).benchReport(id, revision);
        if (!r && revision !== undefined) throw new Error(`no revision ${o.revision} of ${id}`);
        print(o.json, r, () => (r ? formatReport(r) : "no current report published yet"));
        return;
      }
      const api = await client();
      const reports = o.json ? await api.benchReports(id) : await api.benchReportVersions(id);
      print(o.json, reports, () =>
        reports.length
          ? table([
              ["REV", "CREATED", "REASON", "PLAN", "METHOD RESULTS"],
              ...reports.map((r) => [
                String(r.revision),
                r.createdAt,
                r.reason,
                r.planDigest.slice(7, 19),
                r.methods
                  .map(
                    (m) =>
                      `${m.method} ${m.valid}/${m.planned} valid${m.missing ? `, ${m.missing} missing` : ""}`,
                  )
                  .join(" · "),
              ]),
            ])
          : "no report published yet",
      );
    });

  bench
    .command("cancel <job>")
    .description("cancel unfinished work; sealed batch episodes are still verified")
    .action(async (id: string) => {
      const j = await (await client()).benchCancel(id);
      console.log(`${j.id} ${j.state}`);
    });

  bench
    .command("consolidate <job> [sources...]")
    .description("recheck Agent failures, merge valid retries, and remove consumed source jobs")
    .option("--append-tasks", "append new tasks, keeping invalid outcomes and artifacts")
    .option(
      "--replace-failed",
      "adopt successful solves over failed attempts; retain completed invalid retries over non-valid slots",
    )
    .option(
      "--allow-transport-differences",
      "allow proxy/network aliases of the same checkout and credentials",
    )
    .option("--prune-invalid", "delete invalid run artifacts, keeping task outcomes")
    .option("--apply", "apply the plan (default: preview only)")
    .option("--yes", "confirm permanent deletion")
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        sources: string[],
        o: {
          appendTasks?: boolean;
          replaceFailed?: boolean;
          allowTransportDifferences?: boolean;
          pruneInvalid?: boolean;
          apply?: boolean;
          yes?: boolean;
          json?: boolean;
        },
      ) => {
        const c = await client();
        const body = {
          sources,
          appendTasks: !!o.appendTasks,
          replaceFailed: !!o.replaceFailed,
          allowTransportDifferences: !!o.allowTransportDifferences,
          pruneInvalid: !!o.pruneInvalid,
          dryRun: true,
        };
        const plan = await c.benchConsolidate(id, body);
        if (o.apply) {
          await confirmTyped(
            `mark ${plan.reclassified.length} trials invalid, merge ${plan.adopted.length} trials and delete ${plan.removedRuns.length} runs and ${plan.removedJobs.length} source jobs`,
            id,
            o.yes,
          );
        }
        const result = o.apply
          ? await c.benchConsolidate(id, { ...body, dryRun: false, expect: plan.digest })
          : plan;
        print(o.json, result, () => JSON.stringify(result, null, 2));
      },
    );

  bench
    .command("rescore <job>")
    .description(
      "score finished trials again from their saved solve output (no Agent rerun); earlier scores are kept",
    )
    .option("-t, --task <id>", "only this task (repeatable)", collect, [])
    .option("-m, --method <name>", "only this method (repeatable)", collect, [])
    .option("--trial <id>", "TRIAL from orbit bench report JOB --latest (repeatable)", collect, [])
    .option("--json", "print JSON")
    .action(
      async (
        id: string,
        o: { task: string[]; method: string[]; trial: string[]; json?: boolean },
      ) => {
        const r = await (await client()).benchRescore(id, {
          tasks: o.task,
          methods: o.method,
          trials: o.trial,
        });
        print(o.json, r, () =>
          [
            `rescoring ${r.trials.length} trial(s) of ${id}; follow with: orbit bench show ${id}`,
            ...r.skipped.map((x) => `  skipped ${x.trial}: ${x.reason}`),
          ].join("\n"),
        );
      },
    );

  bench
    .command("rm-job <job>")
    .description(
      "permanently delete a finished or cancelled job with all its trials and runs; asks you to type the job id",
    )
    .option("-y, --yes", "skip the typed confirmation (required without a terminal)")
    .option("--json", "print JSON")
    .action(async (id: string, o: { yes?: boolean; json?: boolean }) => {
      const c = await client();
      let expected: ReturnType<typeof jobDeletionScope> | undefined;
      if (!o.yes) {
        const d = await c.benchJob(id, "table");
        expected = jobDeletionScope(d.trials);
        await confirmTyped(
          `delete bench job ${id}${d.job.spec.name ? ` (${d.job.spec.name})` : ""}: ${expected.expectedTrials} trial(s), ${expected.expectedRuns.length} run(s) and their outputs`,
          id,
        );
      }
      const r = await c.benchDeleteJob(id, expected);
      print(o.json, r, () =>
        [
          `deleted job ${id} and ${r.deleted.length} run(s)`,
          ...r.leftovers.map((dir) => `could not fully remove ${dir}`),
        ].join("\n"),
      );
    });

  bench
    .command("usage <jobs...>")
    .description("measured solve use for one benchmark setup; suggested resources are printed only")
    .option("--json", "print JSON")
    .option("--suggest", "print only the suggested changes as a resources-file fragment")
    .action(async (ids: string[], o: { json?: boolean; suggest?: boolean }) => {
      const u = await (await client()).benchUsage(ids);
      if (o.suggest) return console.log(JSON.stringify(suggestFragment(u), null, 2));
      print(o.json, u, () => formatUsageTable(u));
    });

  bench
    .command("compare <jobs...>")
    .description("per-task method comparison; paired means use tasks valid for every method")
    .option("--metric <name>", "metric to compare (default: the primary one)")
    .option("--json", "print JSON")
    .action(async (ids: string[], o: { json?: boolean; metric?: string }) => {
      const c = await (await client()).benchCompare(ids);
      print(o.json, c, () => formatCompare(c, o.metric));
    });
}
