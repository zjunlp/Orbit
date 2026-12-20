// Bench job commands: start a job (`run`), list, inspect, report, cancel, consolidate, rescore,
// remove, measure usage and compare.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { Command } from "commander";
import {
  canCompareSchedulingChoices,
  latestSchedulingWindow,
  type OrbitClient,
  schedulingAdaptiveLimits,
  schedulingForecastCoverage,
} from "../client/index.ts";
import {
  BenchJobFilter,
  BenchSubmissionRequestId,
  CHECK_AGENT_VERSION,
  CHECK_EXPECTED_IDENTITIES,
  CHECK_SCHEDULING_STRUCTURE,
  type Health,
  SamplePlan,
  ScheduleTraceRequest,
  type SchedulingPolicy,
  SchedulingWorkload,
  trialRunIds,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import {
  formatCompare,
  formatJob,
  formatJobs,
  formatReport,
  formatUsageTable,
  suggestFragment,
} from "./bench-format.ts";
import { confirmTyped } from "./confirm.ts";
import { formatAdaptiveWindow, compactTable as table } from "./format.ts";
import { kv, numericOption } from "./options.ts";
import { readTaskFile } from "./task-file.ts";

/**
 * `name=agent[@version][,key=value...]`; a bare `oracle` / `empty` names itself.
 */
export function parseMethod(text: string): Record<string, string> {
  if (text === "oracle" || text === "empty") return { name: text, agent: text };
  const [head, ...rest] = text.split(",");
  const i = head?.indexOf("=") ?? -1;
  if (!head || i <= 0)
    throw new Error(`--method must be name=agent[@version][,key=value...]: ${text}`);
  const [agent = "", version] = head.slice(i + 1).split("@");
  const m: Record<string, string> = { name: head.slice(0, i), agent };
  if (version) m.agentVersion = version;
  const keys = ["auth", "model", "effort", "version", "bundle", "entrypoint", "policyRef"];
  for (const [k, v] of Object.entries(kv(rest, "--method option"))) {
    if (!keys.includes(k)) throw new Error(`unknown --method key ${k} (${keys.join(", ")})`);
    if (k === "version" && version && v !== version)
      throw new Error(`--method ${m.name}: conflicting versions ${version} and ${v}`);
    m[k === "version" ? "agentVersion" : k] = k === "bundle" ? resolve(v) : v;
  }
  return m;
}

/** Refuse a version-pinned method on a daemon that would run its default CLI instead. */
export function requireAgentVersionChecks(health: Health, methods: unknown[]): void {
  if (
    methods.some((m) => (m as { agentVersion?: unknown }).agentVersion) &&
    !health.checks?.includes(CHECK_AGENT_VERSION)
  )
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
      (v, p: string[]) => [...p, v],
      [],
    )
    .option("--methods-file <file>", "JSON array of methods (including external config/passEnv)")
    .option(
      "-t, --task <id>",
      "task id (repeatable; default: all supported)",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--seeds <n>",
      "legacy repetitions per task × method (default: 1)",
      numericOption("integer"),
    )
    .option(
      "--tasks-file <file>",
      "UTF-8 task IDs; checks adjacent split.json when present; mutually exclusive with --task",
    )
    .option("--sample-plan <file>", "frozen C6 sample plan JSON; mutually exclusive with --seeds")
    .option(
      "--batch-size <n>",
      "fixed sequential episodes per solve Run (planned C6 only; service RNG continues)",
      numericOption("integer"),
    )
    .option("--timeout <min>", "solve timeout per trial in minutes", numericOption("float"))
    .option(
      "--workload <json>",
      "declare chain and batch with optional progress, online, solveMs, verifyMs and next",
    )
    .option(
      "--checkpoint <GB>",
      "save failed solve filesystem and session up to this size",
      numericOption("float"),
    )
    .option(
      "--option <KEY=VALUE>",
      "adapter option, e.g. promptLevel=b2 for asi",
      (v, p: string[]) => [...p, v],
      [],
    )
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
      (value, previous: string[]) => [...previous, value],
      [],
    )
    .option(
      "--expect-identity <method=sha256:...>",
      "require a method's exact identity (Harness content, dependencies, settings) (repeatable)",
      (value, previous: string[]) => [...previous, value],
      [],
    )
    .option("--expect-tasks-sha256 <hash>", "require --tasks-file to match this SHA-256")
    .option("--parent <revision>", "the method revision these methods were derived from")
    .option("--note <text>", "what changed in these methods")
    .option(
      "--informed-by <trial>",
      "a trial whose failure led to these methods (repeatable)",
      (v, p: string[]) => [...p, v],
      [],
    )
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
          json?: boolean;
        },
      ) => {
        if (o.tasksFile && o.task.length)
          throw new Error("--tasks-file and --task are mutually exclusive");
        const taskFile = o.tasksFile ? readTaskFile(resolve(o.tasksFile)) : undefined;
        if (
          o.expectTasksSha256 &&
          (!/^[a-f0-9]{64}$/.test(o.expectTasksSha256) ||
            taskFile?.tasksFile.sha256 !== o.expectTasksSha256)
        )
          throw new Error("--tasks-file does not match --expect-tasks-sha256");
        if (o.samplePlan && o.seeds !== undefined)
          throw new Error("--sample-plan and --seeds are mutually exclusive");
        if (o.batchSize !== undefined && !o.samplePlan)
          throw new Error("--batch-size requires --sample-plan");
        const samplePlan = o.samplePlan
          ? SamplePlan.parse(JSON.parse(readFileSync(resolve(o.samplePlan), "utf8")))
          : undefined;
        const workload =
          o.workload === undefined ? undefined : SchedulingWorkload.parse(JSON.parse(o.workload));
        const methods: unknown[] = o.method.map(parseMethod);
        if (o.methodsFile)
          methods.push(...(JSON.parse(readFileSync(o.methodsFile, "utf8")) as unknown[]));
        if (methods.length === 0)
          throw new Error("give at least one --method (e.g. --method oracle)");
        if (o.expectRevision && (methods.length !== 1 || !/^[a-f0-9]{12}$/.test(o.expectRevision)))
          throw new Error("--expect-revision requires exactly one method and a 12-digit revision");
        const expectedBundleDigests = kv(o.expectBundleDigest, "--expect-bundle-digest");
        for (const [method, digest] of Object.entries(expectedBundleDigests))
          if (!/^[a-f0-9]{64}$/.test(digest))
            throw new Error(`${method}: --expect-bundle-digest requires a 64-digit SHA-256`);
        // Lineage applies to the methods under test, not to the calibration baselines.
        const lineage =
          o.parent || o.note || o.informedBy.length
            ? Object.fromEntries(
                (methods as { name: string; agent: string }[])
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
        const api = await client();
        const expectedIdentities = kv(o.expectIdentity, "--expect-identity");
        if (o.expectIdentity.length) requireIdentityChecks(await api.health());
        if (workload?.structure) requireStructureChecks(await api.health());
        if (methods.some((m) => (m as { agentVersion?: string }).agentVersion))
          requireAgentVersionChecks(await api.health(), methods);
        const job = await api.benchSubmit(
          {
            ...(o.requestId === undefined
              ? {}
              : { requestId: BenchSubmissionRequestId.parse(o.requestId) }),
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
            methods: methods as never,
            ...(o.expectBundleDigest.length ? { expectedBundleDigests } : {}),
            ...(o.expectIdentity.length ? { expectedIdentities } : {}),
            ...(o.expectRevision
              ? { expectedRevisions: { [(methods[0] as { name: string }).name]: o.expectRevision } }
              : {}),
            ...(samplePlan
              ? { samplePlan, ...(o.batchSize === undefined ? {} : { batchSize: o.batchSize }) }
              : { seeds: o.seeds }),
            ...(lineage ? { lineage } : {}),
            options: kv(o.option, "--option"),
            timeoutMin: o.timeout,
            checkpoint: o.checkpoint === undefined ? undefined : { maxSizeGB: o.checkpoint },
          },
          o.folder,
        );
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
    .option("--state <state>", "running, verifying, done or cancelled")
    .option("--limit <n>", "jobs per page (0–1000)", numericOption(), 200)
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
        let page = await c.benchJobsPage(filter);
        if ((o.all || o.page || o.search || o.state || o.before) && page.next === undefined)
          throw new Error(
            "This daemon cannot query evaluation history; update or restart Orbit before using history options.",
          );
        const jobs = [...page.jobs];
        const cursors = new Set(filter.before ? [JSON.stringify(filter.before)] : []);
        while (o.all && page.next) {
          const cursor = JSON.stringify(page.next);
          if (cursors.has(cursor))
            throw new Error("daemon returned a repeated evaluation page cursor");
          cursors.add(cursor);
          page = await c.benchJobsPage({ ...filter, before: page.next });
          if (page.next === undefined)
            throw new Error(
              "Daemon stopped returning evaluation page cursors; retry the history query.",
            );
          jobs.push(...page.jobs);
        }
        print(
          o.json || o.page,
          o.page ? page : jobs,
          () =>
            formatJobs(jobs) +
            (page.next ? "\nMore evaluations are available. Use --all or --page to continue." : ""),
        );
      },
    );

  bench
    .command("submission <requestId>")
    .description("find the retained job for an exact submission request UUID")
    .option("--json", "print JSON")
    .action(async (requestId: string, o: { json?: boolean }) => {
      const result = await (await client()).benchSubmission(
        BenchSubmissionRequestId.parse(requestId),
      );
      print(o.json, result, () =>
        result.job
          ? `${result.job.id}: ${result.job.state}`
          : "No retained job found. The request may still be in flight or its job may have been removed.",
      );
    });

  bench
    .command("show <job>")
    .description("trials of a job with their outcome and runs")
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const d = await (await client()).benchJob(id);
      print(o.json, d, () => formatJob(d));
    });

  bench
    .command("trace <jobs...>")
    .description("export a read-only schedule snapshot as JSON for Orbit Web")
    .option("--title <title>", "display title")
    .option("--capacity <n>", "annotate the concurrency limit (C)", numericOption())
    .option("--max-starting <n>", "annotate the simultaneous launch limit (S)", numericOption())
    .option(
      "--from-ms <ms>",
      "select runs overlapping the window starting at this Unix millisecond",
      numericOption(),
    )
    .option(
      "--to-ms <ms>",
      "select runs overlapping the window ending before this Unix millisecond",
      numericOption(),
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

  bench
    .command("timeline <job>")
    .description(
      "where a job's time went: each Run's queueing, start, run and cleanup, requests and peaks",
    )
    .option("--json", "print JSON")
    .action(async (id: string, o: { json?: boolean }) => {
      const t = await (await client()).benchTimeline(id);
      const s = (v: number | null) => (v === null ? "-" : v.toFixed(1));
      const pct = (xs: number[], q: number) =>
        xs.length
          ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]
          : null;
      print(o.json, t, () => {
        const rows = t.runs.map((r) => [
          r.runId,
          r.phase ?? "-",
          r.tasks.join(",").slice(0, 32),
          s(r.seconds.queue),
          s(r.seconds.start),
          s(r.seconds.run),
          s(r.seconds.cleanup),
          `${r.requested.cpus}/${r.requested.memGB}G/${r.requested.gpus}`,
          r.usage ? `${r.usage.peakCpus.toFixed(2)}/${r.usage.peakMemGB.toFixed(2)}G` : "-",
        ]);
        const stats = (["queue", "start", "run", "cleanup"] as const).map((k) => {
          const xs = t.runs.map((r) => r.seconds[k]).filter((v): v is number => v !== null);
          return `${k} p50 ${s(pct(xs, 0.5) ?? null)} s / p95 ${s(pct(xs, 0.95) ?? null)} s`;
        });
        const text = `${table([["RUN", "PHASE", "TASKS", "QUEUE s", "START s", "RUN s", "CLEANUP s", "REQ cpu/mem/gpu", "PEAK cpu/mem"], ...rows])}\n${stats.join(" · ")}`;
        const decisions = t.runs.flatMap((r) => r.scheduling ?? []);
        if (!decisions.length) return text;
        const multi = decisions.filter((d) => d.feasibleChains >= 2);
        const compare = (left: SchedulingPolicy, right: SchedulingPolicy) => {
          const comparable = multi.filter((d) => canCompareSchedulingChoices(d, left, right));
          const differences = comparable.filter((d) => d.choices[left] !== d.choices[right]);
          const summary = comparable.length
            ? `differ in ${differences.length}/${comparable.length} comparisons`
            : "no comparable decisions";
          return `${left} vs ${right} · ${summary}`;
        };
        const total = decisions.reduce((ms, d) => ms + d.planningMs, 0);
        const lines = [
          text,
          `Scheduling · ${decisions.length} decisions · ${multi.length} with ≥2 feasible chains · ${total.toFixed(2)} ms planning total`,
          compare("lookahead", "feedback-first"),
        ];
        const structured = decisions.filter((d) => d.structure);
        if (structured.length) {
          const count = (mode: string) =>
            structured.filter((d) => d.structure?.mode === mode).length;
          lines.push(
            `Structure · ${count("coverage")} first solves · ${count("rotation")} rotations · ${count("work") + count("work-gap")} ranked · ${count("visible")} visible`,
            compare("structure-first", "coverage-first"),
          );
          if (structured.some((d) => d.policy === "delivery-first"))
            lines.push(
              `Delivery · ${count("first-due")} first solves due · ${count("measurement")} by measurement · ${count("delivery-fraction")} by fraction · ${count("delivery-work")} by work`,
              compare("delivery-first", "structure-first"),
            );
        }
        for (const scope of ["host", "inference"] as const) {
          const limits = schedulingAdaptiveLimits(decisions, scope);
          if (!limits) continue;
          const { min, max, count } = limits;
          const name = scope === "host" ? "Docker" : "inference";
          lines.push(
            `Adaptive ${name} limit at dispatch · ${min === max ? min : `${min}–${max}`} · ${count}/${decisions.length} decisions`,
          );
        }
        const latest = latestSchedulingWindow(decisions);
        if (latest) lines.push(`Latest window seen at dispatch · ${formatAdaptiveWindow(latest)}`);
        const coverage = Object.entries(schedulingForecastCoverage(t))
          .filter(([, counts]) => counts.total > 0)
          .map(([name, counts]) => `${name} ${counts.estimated}/${counts.total}`);
        if (coverage.length) lines.push(`Dispatch estimates · ${coverage.join(" · ")}`);
        for (const policy of ["online-lpt", "caas-adapted"] as const) {
          if (decisions.some((d) => d.choices[policy])) lines.push(compare(policy, "fifo"));
        }
        return lines.join("\n");
      });
    });

  bench
    .command("report <job>")
    .description(
      "report revisions of a job: planned samples, attempts used, Orbit and official values",
    )
    .option("-r, --revision <n>", "show one revision in full (default: list all)")
    .option("--latest", "show the current report, or null while awaiting publication")
    .option("--json", "print JSON")
    .action(async (id: string, o: { revision?: string; latest?: boolean; json?: boolean }) => {
      if (o.latest && o.revision !== undefined)
        throw new Error("--latest and --revision are mutually exclusive");
      if (o.latest || o.revision !== undefined) {
        const revision = o.revision === undefined ? undefined : Number(o.revision);
        if (revision !== undefined && (!Number.isSafeInteger(revision) || revision <= 0))
          throw new Error("--revision must be a positive integer");
        const r = await (await client()).benchReport(id, revision);
        if (!r && revision !== undefined) throw new Error(`no revision ${o.revision} of ${id}`);
        print(o.json, r, () => (r ? formatReport(r) : "no current report published yet"));
        return;
      }
      const reports = await (await client()).benchReports(id);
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
    .option("-t, --task <id>", "only this task (repeatable)", (v, p: string[]) => [...p, v], [])
    .option(
      "-m, --method <name>",
      "only this method (repeatable)",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option("--trial <id>", "only this trial (repeatable)", (v, p: string[]) => [...p, v], [])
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
      const d = await c.benchJob(id);
      const runs = d.trials.flatMap(trialRunIds).length;
      await confirmTyped(
        `delete bench job ${id}${d.job.spec.name ? ` (${d.job.spec.name})` : ""}: ${d.trials.length} trial(s), ${runs} run(s) and their outputs`,
        id,
        o.yes,
      );
      const r = await c.benchDeleteJob(id);
      print(o.json, r, () =>
        [
          `deleted job ${id} and ${r.deleted.length} run(s)`,
          ...r.leftovers.map((dir) => `could not remove all files of ${dir}`),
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
