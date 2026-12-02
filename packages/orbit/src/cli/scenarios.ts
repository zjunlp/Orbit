import { resolve } from "node:path";
import type { Command } from "commander";
import type { OrbitClient } from "../client/index.ts";
import {
  ScenarioCalibrationRequest,
  ScenarioDraft,
  type ScenarioPreviewRequest,
  ScenarioTemplate,
} from "../contracts/scenarios.ts";
import type { Print } from "./auth.ts";
import { readBounded } from "./task-file.ts";

export function scenarioInput(
  file: string | undefined,
  options: Record<string, unknown>,
): ScenarioPreviewRequest {
  if (file) {
    const parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(readBounded(resolve(file), 8 * 1024 * 1024)),
    ) as unknown;
    return {
      draft: ScenarioDraft.parse(
        parsed && typeof parsed === "object" && "draft" in parsed ? parsed.draft : parsed,
      ),
    };
  }
  return {
    template: ScenarioTemplate.parse({
      kind: "data-processing",
      difficulty: options.difficulty,
      tasks: Number(options.tasks),
      rows: Number(options.rows),
      seed: Number(options.seed),
      image: options.image,
    }),
  };
}

function templateOptions(command: Command): Command {
  return command
    .option("--difficulty <level>", "filter, deduplicate or aggregate", "deduplicate")
    .option("--tasks <count>", "number of generated tasks (1–50)", "6")
    .option("--rows <count>", "records per task (5–200)", "30")
    .option("--seed <number>", "deterministic generation seed", "1")
    .option("--image <image>", "local Docker image containing Python 3", "python:3.12-slim")
    .option("--json", "print JSON");
}

export function registerScenarioCommands(
  bench: Command,
  client: () => Promise<OrbitClient>,
  print: Print,
): void {
  const scenario = bench
    .command("scenario")
    .description("Build and calibrate declarative practice scenarios");
  scenario
    .command("draft <name>")
    .description(
      "Export a registered scenario definition as JSON, including private reference outputs",
    )
    .action(async (name: string) => {
      print(true, await (await client()).scenarioDraft(name), () => "");
    });
  scenario
    .command("inspect <directory>")
    .description(
      "Read an existing scenario package without executing or registering it; JSON includes private references",
    )
    .option("--json", "print JSON")
    .action(async (directory: string, options: { json?: boolean }) => {
      const result = await (await client()).scenarioInspect({ directory: resolve(directory) });
      const { scenario: found, preview } = result;
      print(options.json, result, () =>
        [
          `Scenario package: ${found.name}`,
          `Directory: ${found.directory}`,
          `Frozen image: ${found.image}`,
          `Digest: ${found.digest}`,
          `${preview.taskCount} tasks · ${preview.inputFiles} input files · ${preview.checks} output checks`,
          "This is the package currently at this directory, not confirmation of an earlier creation request.",
          "No files, registrations or Runs were created or changed. Review it before registering:",
          ...found.nextSteps,
        ].join("\n"),
      );
    });
  templateOptions(
    scenario
      .command("preview [file]")
      .description("Validate a scenario JSON file, or generate a reproducible practice template"),
  ).action(async (file, options) => {
    const result = await (await client()).scenarioPreview(scenarioInput(file, options));
    print(
      options.json,
      result,
      () =>
        `${result.draft.title}\n${result.taskCount} tasks · ${result.inputFiles} input files · ${result.checks} output checks\nPreview digest: ${result.digest}\nNo files, registrations or Runs were created. Use --json to inspect the complete definition.`,
    );
  });
  templateOptions(
    scenario
      .command("create <name> <directory>")
      .description("Freeze a practice package using a local image; does not register or run it")
      .option("--file <file>", "authored draft or preview JSON instead of a template"),
  ).action(async (name, directory, options) => {
    const c = await client();
    const preview = await c.scenarioPreview(scenarioInput(options.file, options));
    const result = await c.scenarioCreate({
      name,
      directory: resolve(directory),
      draft: preview.draft,
      expectedDigest: preview.digest,
    });
    print(
      options.json,
      result,
      () =>
        `Scenario created: ${result.directory}\nFrozen image: ${result.image}\nDigest: ${result.digest}\n${result.nextSteps.join("\n")}`,
    );
  });
  scenario
    .command("calibrate <name>")
    .description("Run empty, wrong-output and reference controls twice, then rescore")
    .option("--sample <count>", "number of tasks to check (1–10)", "3")
    .option("--expected-digest <sha256>", "reviewed scenario version digest")
    .option("--request-id <uuid>", "retry identity; requires --expected-digest")
    .option("--json", "print JSON")
    .action(async (name, options) => {
      const request = ScenarioCalibrationRequest.parse({
        sample: Number(options.sample),
        expectedDigest: options.expectedDigest,
        requestId: options.requestId,
      });
      const job = await (await client()).scenarioCalibrate(name, request);
      print(
        options.json,
        job,
        () =>
          `Calibration: ${job.id} (${job.state})\n${job.submission ? `Request: ${job.submission.requestId}\n` : ""}Follow: orbit bench scenario status ${job.id}\nEvidence: orbit bench show ${job.id}`,
      );
    });
  scenario
    .command("latest <name>")
    .description("Read the latest calibration of the current registered scenario version")
    .option("--json", "print JSON")
    .action(async (name: string, options: { json?: boolean }) => {
      const result = await (await client()).scenarioLatestCalibration(name);
      print(options.json, result, () => {
        const latest = result.latest;
        return latest
          ? `${name}: ${latest.phase === "running" ? "running" : latest.passed ? "passed" : "failed"}\nJob: ${latest.job}\nVersion: ${result.digest}`
          : `${name}: no calibration for this version\nVersion: ${result.digest}`;
      });
    });
  scenario
    .command("status <job>")
    .description("Read calibration checks, including deliberately wrong submissions")
    .option("--json", "print JSON")
    .action(async (job, options) => {
      const result = await (await client()).scenarioCalibration(job);
      print(options.json, result, () =>
        [
          `${result.benchmark}: ${result.phase === "running" ? "running" : result.passed ? "passed" : "failed"}`,
          `Version: ${result.digest ?? "unknown"}`,
          ...result.checks.map((check) => `${check.result}: ${check.name} — ${check.detail}`),
        ].join("\n"),
      );
    });
}
