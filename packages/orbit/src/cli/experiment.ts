import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import type { Command } from "commander";
import { parse, stringify } from "yaml";
import type { OrbitClient } from "../client/index.ts";
import {
  CHECK_BENCHMARK_CONTENT,
  ExperimentConfig,
  type ExperimentJob,
  Folder,
  isAgentMethod,
} from "../contracts/index.ts";
import type { Print } from "./auth.ts";
import { requireAgentVersionChecks, requireIdentityChecks } from "./bench-jobs.ts";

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

export function readExperiment(file: string): ExperimentConfig {
  const text = readFileSync(file === "-" ? 0 : resolve(file), "utf8");
  return ExperimentConfig.parse(parse(text));
}

/** Strict replay requires every evaluated method to have an exact identity. */
export function rerunBody(job: ExperimentJob, strict: boolean) {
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
    requestId: randomUUID(),
    ...(Object.keys(identities).length ? { expectedIdentities: identities } : {}),
  };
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
    .option("-o, --output <file>", "write to a file (.yaml/.yml or .json) instead of stdout")
    .option("--format <format>", "yaml (default), json or text", "yaml")
    .option("--json", "same as --format json")
    .action(
      async (
        ids: string[],
        o: { folder?: string; output?: string; format: string; json?: boolean },
      ) => {
        const c = await client();
        if (o.folder) {
          const folder = Folder.parse(o.folder.replace(/\/+$/, ""));
          const jobs = await c.benchJobs(1000);
          ids.push(
            ...jobs
              .filter((j) => j.folder === folder || j.folder.startsWith(`${folder}/`))
              .map((j) => j.id),
          );
        }
        if (!ids.length) throw new Error("name jobs (orbit bench jobs) or --folder");
        const config = await c.benchExperimentConfig(ids);
        const format = o.json
          ? "json"
          : o.output && extname(o.output) === ".json"
            ? "json"
            : o.format;
        if (!["yaml", "json", "text"].includes(format))
          throw new Error("--format must be yaml, json or text");
        const text =
          format === "json"
            ? `${JSON.stringify(config, null, 2)}\n`
            : format === "text"
              ? `${formatExperiment(config)}\n`
              : HEADER + stringify(config, { lineWidth: 0 });
        if (!o.output) {
          process.stdout.write(text);
          return;
        }
        writeFileSync(resolve(o.output), text, { mode: 0o644 });
        console.error(`${formatExperiment(config)}\n\nWrote ${resolve(o.output)}`);
      },
    );

  bench
    .command("rerun <file>")
    .description("rerun evaluations from an exported experiment config (- reads stdin)")
    .option(
      "--job <id>",
      "only these exported jobs (repeatable)",
      (v, p: string[]) => [...p, v],
      [],
    )
    .option("--strict", "also require the exact method identities (same CLI bytes and endpoint)")
    .option("--check", "check tasks, methods and pins on the daemon without creating jobs")
    .option("-f, --folder <path>", "file the new evaluations in this folder")
    .option("--json", "print JSON")
    .action(
      async (
        file: string,
        o: { job: string[]; strict?: boolean; check?: boolean; folder?: string; json?: boolean },
      ) => {
        const config = readExperiment(file);
        const jobs = o.job.length ? config.jobs.filter((j) => o.job.includes(j.id)) : config.jobs;
        if (!jobs.length) throw new Error(`no exported job matches ${o.job.join(", ")}`);
        const folder = o.folder === undefined ? undefined : Folder.parse(o.folder);
        const c = await client();
        const health = await c.health();
        const results: unknown[] = [];
        const lines: string[] = [];
        const requests = jobs.map((job) => ({ job, body: rerunBody(job, Boolean(o.strict)) }));
        for (const { body } of requests) {
          requireAgentVersionChecks(health, body.methods);
          if (body.expectedIdentities) requireIdentityChecks(health);
          if (
            body.expectedBenchmarkContentDigest &&
            !health.checks?.includes(CHECK_BENCHMARK_CONTENT)
          )
            throw new Error("the daemon cannot check pinned benchmark content; upgrade it first");
        }
        for (const { job, body } of requests) {
          if (o.check) {
            const r = await c.benchCheck(body, folder);
            results.push(r);
            lines.push(
              `${job.id}: ${r.benchmark}, ${r.tasks.length} task(s) pass submission checks`,
            );
          } else {
            const created = await c.benchSubmit(body, folder);
            results.push(created);
            lines.push(`${job.id} → ${created.id}  ${created.state}`);
          }
        }
        print(o.json, results, () =>
          [...lines, ...(o.check ? ["No job created."] : [])].join("\n"),
        );
      },
    );
}
