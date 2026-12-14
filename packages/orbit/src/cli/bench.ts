import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  type BenchLabels,
  BenchmarkInput,
  BenchSplitRequest,
  BenchTaxonomy,
  benchCoverage,
  capabilityAllows,
  formatCalibration,
  MethodAgent,
  PolicyDefinition,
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
import { registerBenchJobs } from "./bench-jobs.ts";
import { registerBenchSubmission } from "./bench-submission.ts";
import { calibrate } from "./calibrate.ts";
import { compactTable as table } from "./format.ts";
import { kv, numericOption } from "./options.ts";
import { registerPreparation } from "./preparation.ts";
import { readBounded } from "./task-file.ts";

async function listedTasks(client: OrbitClient, name: string, method?: string) {
  if (method === undefined) return client.benchTasks(name);
  const agent = MethodAgent.parse(method);
  const { tasks, capabilities } = await client.benchInfo(name);
  const allowed = !capabilities || capabilityAllows(capabilities.methods, agent);
  return tasks.map((task) => {
    if (!task.supported) return task;
    if (!allowed)
      return { ...task, supported: false, reason: `${name} does not support ${agent} methods` };
    if (task.methodLimit && !capabilityAllows(task.methodLimit.methods, agent))
      return { ...task, supported: false, reason: task.methodLimit.reason };
    return task;
  });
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
    .option("--method <agent>", "apply adapter and task limits for this Agent or control")
    .option("--json", "print JSON")
    .action(async (name: string, o: { json?: boolean; method?: string }) => {
      const ts = await listedTasks(await client(), name, o.method);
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
    .option("--method <agent>", "apply adapter and task limits for this Agent or control")
    .option("--json", "print JSON")
    .action(async (name: string, o: { all?: boolean; json?: boolean; method?: string }) => {
      const c = benchCoverage(await listedTasks(await client(), name, o.method));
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

  registerBenchJobs(bench, client, print);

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
}
