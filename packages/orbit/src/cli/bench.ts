import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  BenchIdentity,
  type BenchLabels,
  BenchmarkInput,
  BenchSplitRequest,
  BenchTaxonomy,
  benchCoverage,
  formatCalibration,
  MethodAgent,
  PolicyDefinition,
  ProfileName,
  SamplePlan,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { registerBenchCatalog } from "./bench-catalog.ts";
import {
  formatBenchmarks,
  formatCoverage,
  formatRegistrationResources,
  formatTasks,
} from "./bench-format.ts";
import { registerBenchInit } from "./bench-init.ts";
import { readSamplePlan, registerBenchJobs } from "./bench-jobs.ts";
import { registerBenchSubmission } from "./bench-submission.ts";
import { type CalibrateOptions, calibrate } from "./calibrate.ts";
import { registerExperiment } from "./experiment.ts";
import { compactTable as table } from "./format.ts";
import {
  checkInput,
  integer,
  kv,
  num,
  numericOption,
  parseInput,
  resolveCliPath,
} from "./options.ts";
import { registerPreparation } from "./preparation.ts";
import { parseJson, readDefinition } from "./task-file.ts";

async function listedTasks(
  client: () => Promise<OrbitClient>,
  name: string,
  { method, json }: { method?: string; json?: boolean },
) {
  checkInput(ProfileName, name, "benchmark");
  const agent = method === undefined ? undefined : parseInput(MethodAgent, method, "--method");
  const api = await client();
  const { tasks, resourceError } = await api.benchInfo(name, agent);
  if (!json && resourceError) console.error(`Warning: ${resourceError}`);
  return tasks;
}

export function registerBench(program: Command, client: () => Promise<OrbitClient>, print: Print) {
  const policy = program.command("policy").description("independent model service definitions");
  policy
    .command("add <file>")
    .description("register a policy from a UTF-8 JSON file (max 1 MiB)")
    .option("--json", "print JSON")
    .action(async (file: string, options: { json?: boolean }) => {
      const definition = readDefinition(PolicyDefinition, "policy add", file);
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
    checkInput(ProfileName, name, "policy");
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
    .description("check or register a UTF-8 JSON definition (max 1 MiB, executes adapter tasks)")
    .option("--json", "print JSON")
    .option("--check", "validate and preview task coverage without registering")
    .option("--create-only", "reject an existing registration instead of replacing it")
    .action(
      async (file: string, options: { json?: boolean; check?: boolean; createOnly?: boolean }) => {
        if (options.check && options.createOnly)
          throw new Error("--check and --create-only cannot be combined");
        const definition = readDefinition(BenchmarkInput, "bench add-file", file);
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
    .description("register or replace a benchmark checkout (its adapter must list the tasks)")
    .option("--create-only", "reject an existing registration instead of replacing it")
    .requiredOption(
      "--adapter <adapter>",
      "harbor (task.toml tasks) | asi (ASI-Bench seed31415) | manifest (orbit-bench.yaml) | path of an adapter executable",
    )
    .option(
      "-c, --config <KEY=VALUE>",
      "adapter setting, e.g. harborPython=/opt/harbor-venv/bin/python for harbor",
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
          createOnly?: boolean;
          resources?: string;
          config: string[];
          env: string[];
          passEnv: string[];
          json?: boolean;
        },
      ) => {
        const definition = BenchmarkInput.parse({
          name,
          adapter: o.adapter.includes("/") ? resolveCliPath(o.adapter) : o.adapter,
          path: path && resolveCliPath(path),
          config: kv(o.config, "--config"),
          env: kv(o.env, "--env"),
          passEnv: o.passEnv,
          resources: o.resources && resolveCliPath(o.resources),
        });
        const b = await (await client()).benchmarkPut(definition, { createOnly: o.createOnly });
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
      checkInput(ProfileName, name, "benchmark");
      await (await client()).benchmarkRemove(name);
      console.log(`removed ${name}`);
    });

  bench
    .command("tasks <benchmark>")
    .description("list tasks and whether Orbit can run them")
    .option("--method <agent>", "apply adapter and task limits for this Agent or control")
    .option("--json", "print JSON")
    .action(async (name: string, o: { json?: boolean; method?: string }) => {
      const ts = await listedTasks(client, name, o);
      print(o.json, ts, () => formatTasks(ts));
    });

  bench
    .command("split <benchmark>")
    .description("freeze supported tasks into evolve, gate and final files on the daemon host")
    .requiredOption("--evolve <p>", "evolve proportion (0–1)", num)
    .requiredOption("--gate <p>", "gate proportion (0–1)", num)
    .requiredOption("--final <p>", "final proportion (0–1)", num)
    .requiredOption("--seed <n>", "nonnegative integer split seed", integer)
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
        checkInput(ProfileName, name, "benchmark");
        const { json: _json, ...options } = opts;
        const request = BenchSplitRequest.parse({
          ...options,
          out: opts.out && resolveCliPath(opts.out),
        });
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
    .option("--method <agent>", "apply adapter and task limits for this Agent or control")
    .option("--json", "print JSON")
    .action(async (name: string, o: { all?: boolean; json?: boolean; method?: string }) => {
      const c = benchCoverage(await listedTasks(client, name, o));
      print(o.json, c, () => formatCoverage(c, Boolean(o.all)));
    });

  bench
    .command("calibrate <benchmark>")
    .description(
      "run empty (and oracle) on sampled tasks and check validity, expected scores, repeatability, cleanup and rescore",
    )
    .option("-t, --task <id...>", "calibrate these tasks instead of a sample")
    .option("--sample <n>", "tasks to sample, spread over suites", integer, 3)
    .option("--suite <suite>", "sample only this suite")
    .option("--seeds <n>", "repetitions per task × method", numericOption("integer", "--seeds"), 2)
    .option("--no-oracle", "skip the oracle method")
    .option("--no-rescore", "skip rescoring from saved evidence")
    .option("--policy <name>", "check a registered real model policy on a frozen sample plan")
    .option("--sample-plan <file>", "2–5 frozen C6 episodes for --policy (UTF-8 JSON, max 64 MiB)")
    .option(
      "--budget <min>",
      "total policy-check wall-clock budget, including queue and rescore (default 20, maximum 30)",
      num,
    )
    .option(
      "--timeout <min>",
      "solve timeout per trial in minutes",
      numericOption("number", "--timeout"),
    )
    .option("--wait <min>", "give up waiting after this many minutes", num, 240)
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
        if (o.wait < 0 || !Number.isFinite(o.wait * 60_000))
          throw new Error("--wait must be a nonnegative duration in minutes");
        if (o.timeout !== undefined && o.timeout <= 0)
          throw new Error("--timeout must be positive");
        const common = {
          ...(o.requestId !== undefined ? { requestId: o.requestId } : {}),
          rescore: o.rescore,
          ...(o.timeout === undefined ? {} : { timeoutMin: o.timeout }),
          waitMin: o.wait,
          progress: o.json ? undefined : (t: string) => t && console.error(t),
        };
        let options: CalibrateOptions;
        if (o.policy !== undefined || o.samplePlan !== undefined || o.budget !== undefined) {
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
          options = {
            ...common,
            policyRef: o.policy,
            samplePlan: parseInput(SamplePlan, readSamplePlan(o.samplePlan), "--sample-plan"),
            ...(o.budget === undefined ? {} : { budgetMin: o.budget }),
          };
        } else {
          options = {
            ...common,
            ...(o.task ? { tasks: o.task } : {}),
            sample: o.sample,
            ...(o.suite ? { suite: o.suite } : {}),
            seeds: o.seeds,
            oracle: o.oracle,
          };
        }
        const r = await calibrate(client, name, options);
        print(o.json, r, () => formatCalibration(r));
        if (!r.calibrated) process.exitCode = 1;
      },
    );

  registerBenchJobs(bench, client, print);
  registerExperiment(bench, client, print);

  bench
    .command("label <benchmark>")
    .description(
      "set what benchmark a registration is and its taxonomy (labels do not change how it runs)",
    )
    .option("--id <id>", "benchmark identity; registrations with the same id are one benchmark")
    .option("--title <name>", "display name with --id (default: the id)")
    .option("--version <version>", "benchmark version with --id")
    .option("--variant <variant>", "protocol variant with --id")
    .option("--clear", "remove all labels, used alone")
    .option("--taxonomy <json>", "replace six-axis taxonomy defaults with a JSON object")
    .option("--taxonomy-file <path>", "read six-axis taxonomy defaults from UTF-8 JSON (max 1 MiB)")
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
        checkInput(ProfileName, name, "benchmark");
        if (o.taxonomy !== undefined && o.taxonomyFile !== undefined)
          throw new Error("use only one of --taxonomy and --taxonomy-file");
        const hasTaxonomy = o.taxonomy !== undefined || o.taxonomyFile !== undefined;
        const detail = (["title", "version", "variant"] as const).find(
          (key) => o[key] !== undefined,
        );
        if (o.clear && (o.id !== undefined || detail || hasTaxonomy))
          throw new Error("bench label: --clear cannot be combined with label updates");
        if (detail && o.id === undefined) throw new Error(`bench label: --${detail} requires --id`);
        if (!o.clear && o.id === undefined && !hasTaxonomy)
          throw new Error("bench label: specify --id, --taxonomy, --taxonomy-file or --clear");
        const changes: BenchLabels = {};
        if (o.id !== undefined) {
          changes.identity = {
            id: o.id,
            name: o.title ?? o.id,
            ...(o.version ? { version: o.version } : {}),
            ...(o.variant ? { variant: o.variant } : {}),
          };
          checkInput(BenchIdentity, changes.identity, "bench label");
        }
        if (o.taxonomyFile !== undefined)
          changes.taxonomy = readDefinition(BenchTaxonomy, "--taxonomy-file", o.taxonomyFile);
        else if (o.taxonomy !== undefined)
          changes.taxonomy = parseInput(
            BenchTaxonomy,
            parseJson("--taxonomy", o.taxonomy),
            "--taxonomy",
          );
        const c = await client();
        const labels = o.clear
          ? {}
          : { ...(await c.benchmarks()).find((b) => b.name === name)?.labels, ...changes };
        const b = await c.benchLabel(name, labels);
        print(o.json, b, () => {
          const l = b.labels ?? {};
          return `${b.name}: ${l.identity ? `identity ${l.identity.id}` : "no identity label"}${l.taxonomy ? ` · taxonomy ${Object.keys(l.taxonomy).length} fields` : ""}`;
        });
      },
    );
}
