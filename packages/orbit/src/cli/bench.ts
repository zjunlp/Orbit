import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  type BenchCompare,
  type BenchCoverage,
  type BenchJobDetail,
  BenchJobFilter,
  type BenchJobList,
  type BenchLabels,
  type Benchmark,
  BenchmarkInput,
  type BenchReport,
  type BenchResources,
  BenchSplitRequest,
  BenchSubmissionRequestId,
  type BenchTask,
  BenchTaxonomy,
  type BenchUsage,
  benchCoverage,
  formatCalibration,
  type MethodSummary,
  type MetricSpec,
  PolicyDefinition,
  SamplePlan,
  sampleLabel,
  trialRunIds,
} from "../contracts/index.ts";
import {
  fmtCi,
  fmtMetric,
  formatOfficialCoverage,
  primaryMetric,
  resolveMetrics,
} from "../contracts/metrics.ts";
import type { Print } from "./auth.ts";
import { registerBenchCatalog } from "./bench-catalog.ts";
import { registerBenchInit } from "./bench-init.ts";
import { registerBenchSubmission } from "./bench-submission.ts";
import { calibrate } from "./calibrate.ts";
import { confirmTyped } from "./confirm.ts";
import { formatTokens, formatTokenUsage, compactTable as table } from "./format.ts";
import { kv, numericOption } from "./options.ts";
import { registerPreparation } from "./preparation.ts";
import { readBounded, readTaskFile } from "./task-file.ts";

type Job = BenchJobList["jobs"][number];

/** `72.5% ±3.2`: a metric's mean with the half width of its 95% CI. */
const statText = (s: MethodSummary["metrics"][string] | undefined, m: MetricSpec) =>
  s ? `${fmtMetric(s.mean, m)}${fmtCi(s, m) ? ` ${fmtCi(s, m)}` : ""}` : "-";

/**
 * `name=agent[,key=value...]`; a bare `oracle` / `empty` names itself.
 */
export function parseMethod(text: string): Record<string, string> {
  if (text === "oracle" || text === "empty") return { name: text, agent: text };
  const [head, ...rest] = text.split(",");
  const i = head?.indexOf("=") ?? -1;
  if (!head || i <= 0) throw new Error(`--method must be name=agent[,key=value...]: ${text}`);
  const m: Record<string, string> = { name: head.slice(0, i), agent: head.slice(i + 1) };
  for (const [k, v] of Object.entries(kv(rest, "--method option"))) {
    if (!["auth", "model", "effort", "bundle", "entrypoint", "policyRef"].includes(k))
      throw new Error(
        `unknown --method key ${k} (auth, model, effort, bundle, entrypoint, policyRef)`,
      );
    m[k] = k === "bundle" ? resolve(v) : v;
  }
  return m;
}

function summaryLine(s: MethodSummary, m: MetricSpec): string {
  const bad = [
    s.invalid ? `${s.invalid} invalid` : "",
    s.unknown ? `${s.unknown} unknown` : "",
    s.pending ? `${s.pending} pending` : "",
  ]
    .filter(Boolean)
    .join(", ");
  return `${s.method} ${statText(s.metrics[m.name], m)} (${s.valid}/${s.trials} valid${bad ? `; ${bad}` : ""})`;
}

function formatBenchmarks(bs: Benchmark[]): string {
  if (bs.length === 0) return "no benchmarks; add one with `orbit bench add`";
  return table([
    ["NAME", "ADAPTER", "PATH", "RESOURCES"],
    ...bs.map((b) => [b.name, b.adapter, b.path, b.resources ?? "-"]),
  ]);
}

function formatTasks(ts: BenchTask[]): string {
  if (ts.length === 0) return "no tasks";
  const ok = ts.filter((t) => t.supported).length;
  const rows = [["TASK", "OK", "TITLE / REASON"]];
  for (const t of ts)
    rows.push([t.id, t.supported ? "yes" : "no", (t.supported ? t.title : t.reason) ?? ""]);
  return `${table(rows)}\n${ok}/${ts.length} supported`;
}

function formatCoverage(c: BenchCoverage, all: boolean): string {
  const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "-");
  const suites = [["SUITE", "SUPPORTED", "TASKS", "%"]];
  for (const s of c.suites)
    suites.push([s.suite, String(s.supported), String(s.total), pct(s.supported, s.total)]);
  const reasons = [["TASKS", "REASON", "SUITES"]];
  for (const r of all ? c.reasons : c.reasons.slice(0, 15))
    reasons.push([
      String(r.tasks),
      r.reason,
      r.suites.length > 4
        ? `${r.suites.slice(0, 4).join(", ")} +${r.suites.length - 4}`
        : r.suites.join(", "),
    ]);
  return [
    `${c.supported}/${c.total} tasks supported (${pct(c.supported, c.total)}) — supported means Orbit can run the task under its conditions, not that it is calibrated`,
    "",
    table(suites),
    ...(c.reasons.length
      ? [
          "",
          table(reasons),
          ...(all || c.reasons.length <= 15 ? [] : [`(${c.reasons.length - 15} more; --all)`]),
        ]
      : []),
  ].join("\n");
}

function formatJobs(jobs: Job[]): string {
  if (jobs.length === 0) return "no bench jobs";
  const rows = [["ID", "STATE", "BENCHMARK", "NAME", "METRIC", "METHODS"]];
  for (const j of jobs) {
    const m = primaryMetric(resolveMetrics(j.metrics));
    rows.push([
      j.id,
      j.state,
      j.spec.benchmark,
      j.spec.name ?? "-",
      m.label,
      j.summary.map((s) => summaryLine(s, m)).join(" | "),
    ]);
  }
  return table(rows);
}

function formatReport(r: BenchReport): string {
  const v = (x: number | null | undefined) => (x === null || x === undefined ? "-" : x.toFixed(2));
  const lines = [
    `${r.jobId} revision ${r.revision} (${r.reason}, ${r.createdAt})`,
    `plan ${r.planDigest} · ${r.aggregator} · metric ${r.metric}`,
    r.official
      ? `official rule ${r.official.name}${r.official.version ? ` ${r.official.version}` : ""}: errors ${r.official.errors}, unit ${r.official.unit}`
      : "official rule: none declared by the adapter",
    "",
    table([
      [
        "METHOD",
        "PLANNED",
        "DONE",
        "VALID",
        "INVALID",
        "UNKNOWN",
        "ORBIT",
        "OFFICIAL",
        "TOKENS",
        "FAILURES",
      ],
      ...r.methods.map((m) => [
        m.method,
        String(m.planned),
        String(m.completed),
        String(m.valid),
        String(m.invalid),
        String(m.unknown),
        v(m.orbit?.mean),
        m.official
          ? `${v(m.official.value)} (${formatOfficialCoverage(m.official, m.planned)})`
          : "-",
        formatTokenUsage(m.tokenUsage),
        Object.entries(m.failures)
          .map(([k, n]) => `${k}:${n}`)
          .join(" "),
      ]),
    ]),
    "",
    table([
      ["METHOD", "SAMPLE", "EVAL", "VALUE", "TRIAL", "SOLVE", "TOKENS"],
      ...r.methods.flatMap((m) =>
        m.entries.map((e) => [
          m.method,
          e.sample,
          e.evaluation + (e.failure ? ` (${e.failure})` : ""),
          v(e.value),
          e.trial,
          e.solveRunId ?? "-",
          formatTokens(e.tokens, true),
        ]),
      ),
    ]),
  ];
  return lines.join("\n");
}

function formatJob(d: BenchJobDetail): string {
  const { job } = d;
  const metrics = resolveMetrics(job.metrics);
  const lines = [
    `${job.id}  ${job.state}  ${job.spec.benchmark}${job.spec.name ? `  (${job.spec.name})` : ""}`,
    ...(job.policyWarnings ?? []).map((warning) => `Warning: ${warning}`),
    ...(job.source
      ? [
          `benchmark at ${job.source.describe ?? job.source.commit.slice(0, 12)}${job.source.dirty && !job.source.describe?.endsWith("-dirty") ? " (dirty)" : ""}`,
        ]
      : []),
    ...(job.capabilities
      ? [
          `score: ${job.capabilities.scoreKind} · recheck: ${job.capabilities.rescore}`,
          ...Object.entries(job.capabilities.conditions).map(([key, value]) => `${key}: ${value}`),
        ]
      : []),
    "",
    table([
      ["METHOD", "VALID", ...metrics.map((m) => m.label.toUpperCase())],
      ...d.summary.map((s) => [
        s.method,
        `${s.valid}/${s.trials}`,
        ...metrics.map((m) => statText(s.metrics[m.name], m)),
      ]),
    ]),
    "Means over tasks of the per-task mean of valid trials; ± is the 95% CI clustered by task.",
    ...(job.official
      ? [
          `Official (${job.official.name}${job.official.version ? ` ${job.official.version}` : ""}; errors ${job.official.errors === "fail" ? "count as failures" : "excluded"}, mean over ${job.official.unit}s): ` +
            d.summary
              .map((s) => {
                const o = s.official;
                if (!o) return `${s.method} -`;
                const m = metrics.find((x) => x.name === o.metric);
                return `${s.method} ${o.value === null ? "-" : m ? fmtMetric(o.value, m) : String(o.value)} (${formatOfficialCoverage(o, s.trials)})`;
              })
              .join(" · "),
        ]
      : []),
    "",
  ];
  const rows = [["TASK", "METHOD", "SEED", "STATE", "EVAL", "SCORE", "SOLVE", "VERIFY", "ISSUES"]];
  for (const t of d.trials) {
    const o = t.outcome;
    rows.push([
      t.task,
      t.method,
      sampleLabel(t),
      t.state,
      o?.evaluation ?? "-",
      (o?.score == null ? "-" : `${o.score}/${o.maxScore}`) +
        (t.history.length
          ? ` (was ${t.history.map((h) => h.outcome.score ?? h.outcome.evaluation).join(", ")})`
          : ""),
      t.solveRunId ?? "-",
      t.verifyRunId ?? "-",
      (o?.issues ?? t.issues).join("; "),
    ]);
  }
  return [...lines, table(rows)].join("\n");
}

export function formatRegistrationResources(file: BenchResources | null | undefined): string {
  if (file === undefined)
    return "Resource file preview not returned by this daemon; inspect the file directly.";
  if (file === null) return "No resource file; the adapter supplies solve requests.";
  const defaults = ["cpus", "memGB", "gpus", "gpuMemGB", "gpuReservationGB", "timeoutMin"] as const;
  const values =
    defaults
      .filter((key) => file.default[key] !== undefined)
      .map((key) => `${key}=${file.default[key]}`)
      .join(" ") || "none";
  return `File defaults: ${values}\n${Object.keys(file.tasks).length} task-specific entries (full values in --json).\nTask entries override file defaults; file values override the adapter. Solve only; evaluation timeout wins. These are file overrides, not final Run requests.`;
}

const gb = (v: number | null | undefined) => (v == null ? "-" : String(v));

export function formatUsageTable(u: BenchUsage): string {
  if (u.rows.length === 0) return "no finished solve runs";
  const rows = [
    [
      "TASK",
      "RUNS sampled/total",
      "RAM RUNS",
      "CPU RUNS",
      "MEM GiB total/main",
      "GPU GiB total/card",
      "GPU GiB reserve/min",
      "GPU RUNS",
      "CPU total/main",
      "MIN max/limit",
      "TOKENS",
      "SUGGEST",
      "NOTES",
    ],
  ];
  for (const r of u.rows) {
    const q = r.requested;
    rows.push([
      r.task,
      r.totalRuns === undefined ? "?/?" : `${r.runs}/${r.totalRuns}`,
      `${r.memoryMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${r.cpuMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${gb(r.peakMemGB)}/${gb(q.memGB)}`,
      `${gb(r.peakGpuMemGB)}/${gb(r.peakGpuMemPerCardGB)}`,
      q.gpus ? `${gb(q.gpuReservationGB)}/${gb(q.gpuMemGB)}` : "-",
      `${r.gpuMeasuredRuns ?? "?"}/${r.totalRuns ?? "?"}`,
      `${gb(r.peakCpus)}/${gb(q.cpus)}`,
      `${gb(r.maxMinutes)}/${gb(q.timeoutMin)}`,
      formatTokenUsage(r.tokenUsage),
      Object.entries(r.suggest)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ") || "-",
      r.notes.join("; "),
    ]);
  }
  return `${table(rows)}\nCoverage counts finished attempts with each resource measured; ? means unknown historical coverage.\nPeaks include service containers; requests describe the main container.\nSuggestions are not applied: edit the resources file (bench add --resources) yourself.`;
}

/** Suggested changes as `tasks` entries of a resources file, with the measurements as evidence. */
export function suggestFragment(u: BenchUsage): { tasks: Record<string, object> } {
  const tasks: Record<string, object> = {};
  for (const r of u.rows) {
    if (Object.keys(r.suggest).length === 0) continue;
    tasks[r.task] = {
      ...r.suggest,
      evidence:
        `orbit bench usage ${u.jobs.join(" ")}: ` +
        (r.totalRuns === undefined
          ? `${r.runs} usage record(s), sampling coverage unknown, `
          : `${r.runs} sampled of ${r.totalRuns} finished run(s), `) +
        `peak total memory ${gb(r.peakMemGB)} GiB, ` +
        `peak GPU total ${gb(r.peakGpuMemGB)} GiB, per-card peak ${gb(r.peakGpuMemPerCardGB)} GiB, total peak CPU ${gb(r.peakCpus)}, longest ${gb(r.maxMinutes)} min` +
        (r.notes.length ? `; ${r.notes.join("; ")}` : ""),
    };
  }
  return { tasks };
}

/** One metric of a comparison: per-task cells, means over all and paired tasks, Δ to the first column. */
export function formatCompare(c: BenchCompare, metric?: string): string {
  const m = metric ? c.metrics.find((x) => x.name === metric) : primaryMetric(c.metrics);
  if (!m)
    throw new Error(
      `metric ${metric} is not shared by these jobs (${c.metrics.map((x) => x.name).join(", ")})`,
    );
  const st = c.stats[m.name];
  const keys = c.columns.map((x) => x.key);
  const col = (k: string) => st?.columns[k];
  const rows = [[`TASK · ${m.label}`, ...keys]];
  for (const r of c.rows)
    rows.push([
      r.task,
      ...keys.map((k) => {
        const n = r.counts[k];
        return n ? `${fmtMetric(r.values[m.name]?.[k], m)} (${n})` : "";
      }),
    ]);
  rows.push(["mean (all tasks)", ...keys.map((k) => statText(col(k)?.all ?? undefined, m))]);
  rows.push([
    `mean (paired, ${st?.pairedTasks ?? 0} tasks)`,
    ...keys.map((k) => statText(col(k)?.paired ?? undefined, m)),
  ]);
  rows.push([
    `Δ vs ${keys[0] ?? "-"} (paired)`,
    ...keys.map((k, i) => {
      const d = col(k)?.diff;
      if (i === 0 || !d) return i === 0 ? "" : "-";
      const ci = fmtCi(d, m);
      return `${fmtMetric(d.mean, m, true)}${ci ? ` ${ci}` : ""}`;
    }),
  ]);
  rows.push([
    "tokens (all solve attempts)",
    ...c.columns.map((column) => formatTokenUsage(column.tokenUsage)),
  ]);
  const others = c.metrics.filter((x) => x.name !== m.name).map((x) => x.name);
  return [
    table(rows),
    "± is the 95% CI clustered by task; Δ is the mean per-task difference on tasks both columns have.",
    ...(others.length ? [`other metrics: ${others.join(", ")} (--metric <name>)`] : []),
  ].join("\n");
}

export function registerBench(program: Command, client: () => Promise<OrbitClient>, print: Print) {
  const policy = program.command("policy").description("independent model service definitions");
  policy
    .command("add <file>")
    .option("--json", "print JSON")
    .action(async (file: string, options: { json?: boolean }) => {
      const definition = PolicyDefinition.parse(JSON.parse(readFileSync(resolve(file), "utf8")));
      const saved = await (await client()).policyPut(definition);
      print(options.json, saved, () => `registered policy ${saved.name} (${saved.version})`);
    });
  policy
    .command("ls")
    .option("--json", "print JSON")
    .action(async (options: { json?: boolean }) => {
      const policies = await (await client()).policies();
      print(options.json, policies, () =>
        table([
          ["NAME", "VERSION", "CONNECTOR", "PROFILE"],
          ...policies.map((p) => [p.name, p.version, p.connector, p.profile.id]),
        ]),
      );
    });
  policy.command("rm <name>").action(async (name: string) => {
    await (await client()).policyRemove(name);
    print(false, { ok: true }, () => `removed policy ${name}`);
  });
  const bench = program
    .command("bench")
    .description("benchmarks: planned samples or task × method × seed as solve + verify runs");

  registerPreparation(bench, client, print);
  registerBenchInit(bench, client, print);
  registerBenchCatalog(bench, client, print);
  registerBenchSubmission(bench, client);
  bench
    .command("add-file <file>")
    .description("check or register a benchmark JSON definition (executes its adapter tasks)")
    .option("--json", "print JSON")
    .option("--check", "validate and preview task coverage without registering")
    .option("--create-only", "reject an existing registration instead of replacing it")
    .action(
      async (file: string, options: { json?: boolean; check?: boolean; createOnly?: boolean }) => {
        if (options.check && options.createOnly)
          throw new Error("--check and --create-only cannot be combined");
        const definition = BenchmarkInput.parse(
          JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              readBounded(resolve(file), 1024 * 1024),
            ),
          ),
        );
        const c = await client();
        if (options.check) {
          const result = await c.benchmarkCheck(definition);
          print(
            options.json,
            result,
            () =>
              `Checked ${result.definition.name}; ${result.existing ? "name already registered" : "name available"}\n${formatCoverage(result.coverage, true)}\n${formatRegistrationResources(result.resourceFile)}\nNo registration or runs created.`,
          );
        } else {
          const saved = await c.benchmarkPut(definition, { createOnly: options.createOnly });
          print(options.json, saved, () => `registered benchmark ${saved.name}`);
        }
      },
    );
  bench
    .command("add <name> <path>")
    .description("register a benchmark checkout (its adapter must list the tasks)")
    .requiredOption(
      "--adapter <adapter>",
      "harbor (task.toml tasks) | asi (ASI-Bench seed31415) | manifest (orbit-bench.yaml) | path of an adapter executable",
    )
    .option(
      "-c, --config <KEY=VALUE>",
      "adapter setting, e.g. python=/venv/bin/python for asi",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "-e, --env <KEY=VALUE>",
      "non-secret variable for every run",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--pass-env <VAR>",
      "variable copied from the daemon environment into verify runs (e.g. a judge API key)",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option(
      "--resources <file>",
      "JSON file of per-task solve resources (default + tasks); see the bench adapter guide",
    )
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        path: string,
        o: {
          adapter: string;
          resources?: string;
          config: string[];
          env: string[];
          passEnv: string[];
          json?: boolean;
        },
      ) => {
        const b = await (await client()).benchmarkPut({
          name,
          adapter: o.adapter.includes("/") ? resolve(o.adapter) : o.adapter,
          path: resolve(path),
          config: kv(o.config, "--config"),
          env: kv(o.env, "--env"),
          passEnv: o.passEnv,
          resources: o.resources ? resolve(o.resources) : undefined,
        });
        print(o.json, b, () => `saved ${b.name}: ${b.adapter} ${b.path}`);
      },
    );

  bench
    .command("ls")
    .description("list registered benchmarks")
    .option("--json", "print JSON")
    .action(async (o: { json?: boolean }) => {
      const bs = await (await client()).benchmarks();
      print(o.json, bs, () => formatBenchmarks(bs));
    });

  bench
    .command("rm <name>")
    .description("unregister a benchmark (its jobs are kept)")
    .action(async (name: string) => {
      await (await client()).benchmarkRemove(name);
      console.log(`removed ${name}`);
    });

  bench
    .command("tasks <benchmark>")
    .description("list tasks and whether Orbit can run them")
    .option("--json", "print JSON")
    .action(async (name: string, o: { json?: boolean }) => {
      const ts = await (await client()).benchTasks(name);
      print(o.json, ts, () => formatTasks(ts));
    });

  bench
    .command("split <benchmark>")
    .description("freeze supported tasks into evolve, gate and final files on the daemon host")
    .requiredOption("--evolve <p>", "evolve proportion (0–1)", numericOption())
    .requiredOption("--gate <p>", "gate proportion (0–1)", numericOption())
    .requiredOption("--final <p>", "final proportion (0–1)", numericOption())
    .requiredOption("--seed <n>", "nonnegative integer split seed", numericOption())
    .option("--stratify <tag>", "preserve suite representation (suite)")
    .requiredOption("--out <directory>", "new directory on the daemon host; parent must exist")
    .option("--json", "print result as JSON")
    .action(
      async (
        name: string,
        opts: {
          evolve: number;
          gate: number;
          final: number;
          seed: number;
          stratify?: string;
          out: string;
          json?: boolean;
        },
      ) => {
        const { json: _json, ...options } = opts;
        const request = BenchSplitRequest.parse({ ...options, out: resolve(opts.out) });
        const result = await (await client()).benchSplit(name, request);
        print(
          opts.json,
          result,
          () =>
            `Saved task split to ${result.out}: evolve ${result.manifest.files.evolve.count}, gate ${result.manifest.files.gate.count}, final ${result.manifest.files.final.count}`,
        );
      },
    );

  bench
    .command("coverage <benchmark>")
    .description("count supported tasks by suite and the reasons the others cannot run")
    .option("--all", "list every reason")
    .option("--json", "print JSON")
    .action(async (name: string, o: { all?: boolean; json?: boolean }) => {
      const c = benchCoverage(await (await client()).benchTasks(name));
      print(o.json, c, () => formatCoverage(c, Boolean(o.all)));
    });

  bench
    .command("calibrate <benchmark>")
    .description(
      "run empty (and oracle) on sampled tasks and check validity, expected scores, repeatability, cleanup and rescore",
    )
    .option("-t, --task <id...>", "calibrate these tasks instead of a sample")
    .option("--sample <n>", "tasks to sample, spread over suites", numericOption("integer"), 3)
    .option("--suite <suite>", "sample only this suite")
    .option("--seeds <n>", "repetitions per task × method", numericOption("integer"), 2)
    .option("--no-oracle", "skip the oracle method")
    .option("--no-rescore", "skip rescoring from saved evidence")
    .option("--policy <name>", "check a registered real model policy on a frozen sample plan")
    .option("--sample-plan <file>", "2–5 frozen C6 episodes for --policy")
    .option(
      "--budget <min>",
      "total policy-check wall-clock budget, including queue and rescore (default 20, maximum 30)",
      numericOption("float"),
    )
    .option("--timeout <min>", "solve timeout per trial in minutes", numericOption("float"))
    .option("--wait <min>", "give up waiting after this many minutes", numericOption("float"), 240)
    .option("--request-id <uuid>", "reuse the same calibration inputs after an uncertain response")
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        o: {
          task?: string[];
          sample: number;
          suite?: string;
          seeds: number;
          oracle: boolean;
          rescore: boolean;
          timeout?: number;
          wait: number;
          json?: boolean;
          requestId?: string;
          policy?: string;
          samplePlan?: string;
          budget?: number;
        },
        command: Command,
      ) => {
        if (o.policy || o.samplePlan || o.budget !== undefined) {
          if (!o.policy || !o.samplePlan)
            throw new Error("--policy and --sample-plan are required together");
          if (
            o.task ||
            o.suite ||
            ["sample", "seeds", "oracle"].some((key) => command.getOptionValueSource(key) === "cli")
          )
            throw new Error(
              "policy checks use the frozen sample plan; --task, --suite, --sample, --seeds and --no-oracle do not apply",
            );
          const r = await calibrate(await client(), name, {
            ...(o.requestId !== undefined ? { requestId: o.requestId } : {}),
            policyRef: o.policy,
            samplePlan: SamplePlan.parse(JSON.parse(readFileSync(resolve(o.samplePlan), "utf8"))),
            ...(o.budget === undefined ? {} : { budgetMin: o.budget }),
            rescore: o.rescore,
            ...(o.timeout ? { timeoutMin: o.timeout } : {}),
            waitMin: o.wait,
            progress: o.json ? undefined : (t) => t && console.error(t),
          });
          print(o.json, r, () => formatCalibration(r));
          if (!r.calibrated) process.exitCode = 1;
          return;
        }
        const r = await calibrate(await client(), name, {
          ...(o.requestId !== undefined ? { requestId: o.requestId } : {}),
          ...(o.task ? { tasks: o.task } : {}),
          sample: o.sample,
          ...(o.suite ? { suite: o.suite } : {}),
          seeds: o.seeds,
          oracle: o.oracle,
          rescore: o.rescore,
          ...(o.timeout ? { timeoutMin: o.timeout } : {}),
          waitMin: o.wait,
          progress: o.json ? undefined : (t) => t && console.error(t),
        });
        print(o.json, r, () => formatCalibration(r));
        if (!r.calibrated) process.exitCode = 1;
      },
    );

  bench
    .command("run <benchmark>")
    .description("start a job from a sample plan or task × method × seed")
    .option(
      "-m, --method <spec>",
      "name=agent[,auth=P,model=M,effort=E,bundle=DIR,entrypoint=E,policyRef=P]; agent: CLI name | external | oracle | empty | policy",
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
        const job = await (await client()).benchSubmit(
          {
            ...(o.requestId === undefined
              ? {}
              : { requestId: BenchSubmissionRequestId.parse(o.requestId) }),
            name: o.name,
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
            ...(o.expectIdentity.length
              ? { expectedIdentities: kv(o.expectIdentity, "--expect-identity") }
              : {}),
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
    .command("label <benchmark>")
    .description(
      "set what benchmark a registration is and its taxonomy (labels do not change how it runs)",
    )
    .option("--id <id>", "benchmark identity; registrations with the same id are one benchmark")
    .option("--title <name>", "display name of the benchmark (default: the id)")
    .option("--version <version>", "benchmark version")
    .option("--variant <variant>", "protocol variant")
    .option("--clear", "remove the labels")
    .option("--taxonomy <json>", "replace six-axis taxonomy defaults with a JSON object")
    .option("--taxonomy-file <path>", "read six-axis taxonomy defaults from a JSON file")
    .option("--json", "print JSON")
    .action(
      async (
        name: string,
        o: {
          id?: string;
          title?: string;
          version?: string;
          variant?: string;
          taxonomy?: string;
          taxonomyFile?: string;
          clear?: boolean;
          json?: boolean;
        },
      ) => {
        if (o.taxonomy !== undefined && o.taxonomyFile !== undefined)
          throw new Error("use only one of --taxonomy and --taxonomy-file");
        if (o.clear && (o.taxonomy !== undefined || o.taxonomyFile !== undefined))
          throw new Error("--clear cannot be combined with taxonomy options");
        const taxonomy =
          o.taxonomy !== undefined || o.taxonomyFile !== undefined
            ? BenchTaxonomy.parse(
                JSON.parse(o.taxonomy ?? readFileSync(resolve(o.taxonomyFile as string), "utf8")),
              )
            : undefined;
        const c = await client();
        const current =
          (await c.benchmarks()).find((b) => b.name === name)?.labels ?? ({} as BenchLabels);
        const labels: BenchLabels = o.clear
          ? {}
          : {
              ...current,
              ...(o.id
                ? {
                    identity: {
                      id: o.id,
                      name: o.title ?? o.id,
                      ...(o.version ? { version: o.version } : {}),
                      ...(o.variant ? { variant: o.variant } : {}),
                    },
                  }
                : {}),
              ...(taxonomy !== undefined ? { taxonomy } : {}),
            };
        const b = await c.benchLabel(name, labels);
        print(o.json, b, () => {
          const l = b.labels ?? {};
          return `${b.name}: ${l.identity ? `identity ${l.identity.id}` : "no identity label"}${l.taxonomy ? ` · taxonomy ${Object.keys(l.taxonomy).length} fields` : ""}`;
        });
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
        return `${table([["RUN", "PHASE", "TASKS", "QUEUE s", "START s", "RUN s", "CLEANUP s", "REQ cpu/mem/gpu", "PEAK cpu/mem"], ...rows])}\n${stats.join(" · ")}`;
      });
    });

  bench
    .command("report <job>")
    .description(
      "report revisions of a job: planned samples, attempts used, Orbit and official values",
    )
    .option("-r, --revision <n>", "show one revision in full (default: list all)")
    .option("--json", "print JSON")
    .action(async (id: string, o: { revision?: string; json?: boolean }) => {
      const reports = await (await client()).benchReports(id);
      if (o.revision) {
        const r = reports.find((x) => x.revision === Number(o.revision));
        if (!r) throw new Error(`no revision ${o.revision} of ${id}`);
        print(o.json, r, () => formatReport(r));
        return;
      }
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
          : "no report yet (the job is still running)",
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
