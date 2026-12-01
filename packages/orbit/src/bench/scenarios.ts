import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { OrbitPaths } from "../config/paths.ts";
import {
  type BenchJobDetail,
  type BenchJobSubmissionInput,
  BenchmarkInput,
  type CalibrationCheck,
} from "../contracts/bench.ts";
import { ProfileName } from "../contracts/common.ts";
import type { Run } from "../contracts/runs.ts";
import {
  type ScenarioCalibration,
  ScenarioCalibrationRequest,
  type ScenarioCreated,
  ScenarioCreateRequest,
  ScenarioDraft,
  type ScenarioInspection,
  ScenarioInspectRequest,
  type ScenarioLatestCalibration,
  type ScenarioPreview,
  ScenarioPreviewRequest,
} from "../contracts/scenarios.ts";
import { exec } from "../lib/exec.ts";
import { UserError } from "../runs/errors.ts";
import { contentDigest } from "./samples.ts";
import { SCENARIO_RUNTIME, SCENARIO_RUNTIME_VERSION } from "./scenario-runtime.ts";
import { generateScenario } from "./scenario-template.ts";
import type { BenchService } from "./service.ts";

export const SCENARIO_FILE = "scenario.json";
export const SCENARIO_RUNTIME_DIGEST = createHash("sha256").update(SCENARIO_RUNTIME).digest("hex");
export const scenarioDigest = (draft: ScenarioDraft) =>
  createHash("sha256")
    .update(JSON.stringify({ runtime: SCENARIO_RUNTIME_DIGEST, draft }))
    .digest("hex");

export function previewScenario(value: unknown): ScenarioPreview {
  const input = ScenarioPreviewRequest.parse(value);
  const draft = "template" in input ? generateScenario(input.template) : input.draft;
  return {
    draft,
    digest: scenarioDigest(draft),
    taskCount: draft.tasks.length,
    inputFiles: draft.tasks.reduce((sum, task) => sum + task.inputs.length, 0),
    checks: draft.tasks.reduce((sum, task) => sum + task.expected.length, 0),
  };
}

function sameScenarioFile(a: ReturnType<typeof fstatSync>, b: ReturnType<typeof fstatSync>) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.nlink === b.nlink
  );
}

function readScenarioFile(file: string, maxBytes: number, rejectLinks = false): Buffer {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes || (rejectLinks && before.nlink !== 1))
      throw new Error(
        `${basename(file)} must be a regular file of at most ${maxBytes} bytes${rejectLinks ? " without links" : ""}`,
      );
    if (realpathSync(`/proc/self/fd/${fd}`) !== file)
      throw new Error(`${basename(file)} changed location while opening`);
    const buffer = Buffer.alloc(before.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = readSync(fd, buffer, used, buffer.length - used, used);
      if (!count) break;
      used += count;
    }
    if (
      used !== before.size ||
      !sameScenarioFile(before, fstatSync(fd)) ||
      !sameScenarioFile(before, lstatSync(file)) ||
      realpathSync(`/proc/self/fd/${fd}`) !== file
    )
      throw new Error(`${basename(file)} changed while reading`);
    return buffer.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}

export function readScenario(
  benchmark: { path: string; config: Record<string, string> },
  options: { rejectLinks?: boolean } = {},
) {
  if (Object.keys(benchmark.config).some((key) => key !== "digest"))
    throw new Error("scenario adapter accepts only its frozen digest");
  const directory = realpathSync(benchmark.path);
  if (options.rejectLinks && directory !== resolve(benchmark.path))
    throw new Error("Scenario directory changed to a symlink while inspecting");
  const file = join(directory, SCENARIO_FILE);
  const draft = ScenarioDraft.parse(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readScenarioFile(file, 4 * 1024 * 1024, options.rejectLinks),
      ),
    ),
  );
  const digest = scenarioDigest(draft);
  if (benchmark.config.digest !== digest)
    throw new Error(
      "Scenario content or grader version changed. Create and register a new version.",
    );
  if (!/^sha256:[a-f0-9]{64}$/.test(draft.image))
    throw new Error("Scenario runtime must be pinned to a local immutable Docker image ID");
  const runtimePath = join(directory, "runtime.py");
  const runtime = readScenarioFile(runtimePath, 65536, options.rejectLinks);
  if (createHash("sha256").update(runtime).digest("hex") !== SCENARIO_RUNTIME_DIGEST)
    throw new Error("Scenario grader is not the trusted runtime for this Orbit version");
  if (options.rejectLinks && realpathSync(benchmark.path) !== directory)
    throw new Error("Scenario directory changed while inspecting");
  return { draft, digest, runtimePath };
}

function scenarioCommands(name: string, directory: string, digest: string): string[] {
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  return [
    `orbit bench add-file ${quote(join(directory, "benchmark.json"))} --create-only`,
    `orbit bench scenario calibrate ${quote(name)} --expected-digest ${digest}`,
    `orbit bench run ${quote(name)} -m mine=codex,auth=<profile>`,
  ];
}

export function inspectScenario(
  paths: Pick<OrbitPaths, "home" | "data">,
  value: unknown,
): ScenarioInspection {
  const request = ScenarioInspectRequest.parse(value);
  try {
    if (!isAbsolute(request.directory) || request.directory.includes("\0"))
      throw new Error("Choose an existing absolute scenario directory on the daemon machine");
    const directory = resolve(request.directory);
    let ancestor = directory;
    while (true) {
      const stat = lstatSync(ancestor);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error(
          "Scenario directory and its ancestors must be real directories without symlinks",
        );
      if (dirname(ancestor) === ancestor) break;
      ancestor = dirname(ancestor);
    }
    if (realpathSync(directory) !== directory)
      throw new Error("Scenario directory changed while opening");
    for (const root of [paths.home, paths.data]) {
      const actual = (() => {
        try {
          return realpathSync(root);
        } catch {
          return resolve(root);
        }
      })();
      if (directory === actual || directory.startsWith(actual + sep))
        throw new Error("Scenario source packages must be outside Orbit home and data directories");
    }
    const definition = BenchmarkInput.strict().parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          readScenarioFile(join(directory, "benchmark.json"), 65536, true),
        ),
      ),
    );
    if (definition.adapter !== "scenario")
      throw new Error(
        "Only declarative scenario packages can be inspected; no adapter is executed",
      );
    if (definition.path !== directory)
      throw new Error("benchmark.json path does not match the inspected directory");
    if (Object.keys(definition.env).length || definition.passEnv.length || definition.resources)
      throw new Error(
        "Scenario packages must not supply environment, secret names or external resource overrides",
      );
    const { draft, digest } = readScenario(definition, { rejectLinks: true });
    return {
      scenario: {
        name: definition.name,
        directory,
        digest,
        image: draft.image,
        files: [SCENARIO_FILE, "runtime.py", "benchmark.json"],
        definition,
        nextSteps: scenarioCommands(definition.name, directory, digest),
      },
      preview: previewScenario({ draft }),
    };
  } catch (error) {
    throw new UserError(`Cannot inspect this scenario package: ${(error as Error).message}`);
  }
}

export function registeredScenarioDraft(
  bench: Pick<BenchService, "benchmark">,
  name: string,
): ScenarioPreview {
  const benchmark = bench.benchmark(name);
  if (benchmark.adapter !== "scenario")
    throw new UserError("Choose a registered scenario benchmark");
  try {
    return previewScenario({ draft: readScenario(benchmark).draft });
  } catch (error) {
    throw new UserError(`Cannot reopen this frozen scenario: ${(error as Error).message}`);
  }
}

export function latestScenarioCalibration(
  bench: Pick<BenchService, "benchmark" | "latestScenarioCalibrationJob" | "job">,
  name: string,
  readRun: (id: string) => Run | null,
): ScenarioLatestCalibration {
  const { digest } = registeredScenarioDraft(bench, name);
  const job = bench.latestScenarioCalibrationJob(name, digest);
  return {
    benchmark: name,
    digest,
    latest: job ? scenarioCalibration(bench.job(job.id), readRun) : null,
  };
}

export async function pinScenarioImage(image: string): Promise<string> {
  const result = await exec("docker", ["image", "inspect", "--format", "{{.Id}}", image]);
  const id = result.stdout.trim();
  if (result.code !== 0 || !/^sha256:[a-f0-9]{64}$/.test(id))
    throw new UserError(
      `Image ${image} is not available on the daemon machine. Prepare a Docker image containing Python 3, then create the scenario again.`,
    );
  return id;
}

export async function createScenario(
  paths: Pick<OrbitPaths, "home" | "data">,
  value: unknown,
  resolveImage: (image: string) => Promise<string> = pinScenarioImage,
): Promise<ScenarioCreated> {
  const request = ScenarioCreateRequest.parse(value);
  if (scenarioDigest(request.draft) !== request.expectedDigest)
    throw new UserError("Scenario changed after preview. Preview it again before creating.");
  if (!isAbsolute(request.directory) || request.directory.includes("\0"))
    throw new UserError("Choose a new absolute directory on the daemon machine");
  const requested = resolve(request.directory);
  let ancestor = dirname(requested);
  while (true) {
    if ((await lstat(ancestor)).isSymbolicLink())
      throw new UserError("Scenario directory must not have symlink ancestors");
    if (dirname(ancestor) === ancestor) break;
    ancestor = dirname(ancestor);
  }
  const directory = join(await realpath(dirname(requested)), basename(requested));
  for (const root of [paths.home, paths.data]) {
    const actual = await realpath(root).catch(() => resolve(root));
    if (directory === actual || directory.startsWith(actual + sep))
      throw new UserError(
        "Create scenario source packages outside Orbit home and data directories",
      );
  }
  if (await lstat(directory).catch(() => null))
    throw new UserError("Scenario directory already exists");
  const image = await resolveImage(request.draft.image);
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    throw new UserError("Image resolver did not return an immutable Docker image ID");
  const draft = ScenarioDraft.parse({ ...request.draft, image });
  const digest = scenarioDigest(draft);
  const definition = {
    name: request.name,
    adapter: "scenario",
    path: directory,
    config: { digest },
    env: {},
    passEnv: [],
  } satisfies BenchmarkInput;
  const nextSteps = scenarioCommands(request.name, directory, digest);
  const files: Record<string, string> = {
    [SCENARIO_FILE]: `${JSON.stringify(draft)}\n`,
    "runtime.py": SCENARIO_RUNTIME,
    "benchmark.json": `${JSON.stringify(definition, null, 2)}\n`,
    "README.md": `# ${draft.title}\n\nDeclarative file-processing practice benchmark.\n\nDigest: ${digest}\nRuntime: ${image}\nGrader: ${SCENARIO_RUNTIME_VERSION} (${SCENARIO_RUNTIME_DIGEST})\n\nThe source package contains private expected outputs. Never mount it into an Agent solve or an RSI editor. The trusted scenario adapter exposes only task inputs to solve and grades outputs in a separate offline Run. Changing any task, input, reference, runtime image or grader requires a newly created version.\n\nRegistration does not prove calibration. Empty and deliberately wrong submissions must score zero; the reference output must score one. Reference-output replay checks grading, not independent task solvability. Review authored instructions and references before using this benchmark. Generated practice is not held-out evidence of improved capability.\n\n${nextSteps.join("\n")}\n`,
  };
  const stage = await mkdtemp(join(dirname(directory), ".orbit-scenario-"));
  let created = false;
  let published = false;
  try {
    for (const [name, content] of Object.entries(files))
      await writeFile(join(stage, name), content, { flag: "wx", mode: 0o600 });
    await mkdir(directory, { mode: 0o700 });
    created = true;
    await rename(stage, directory);
    published = true;
    return {
      name: request.name,
      directory,
      digest,
      image,
      files: Object.keys(files),
      definition,
      nextSteps,
    };
  } finally {
    if (!published) {
      await rm(stage, { recursive: true, force: true });
      if (created) await rmdir(directory).catch(() => undefined);
    }
  }
}

export async function calibrateScenario(bench: BenchService, name: string, value: unknown) {
  const input = ScenarioCalibrationRequest.parse(value);
  const benchmarkName = ProfileName.parse(name);
  const prepare = (): BenchJobSubmissionInput => {
    const benchmark = bench.benchmark(benchmarkName);
    if (benchmark.adapter !== "scenario")
      throw new UserError("Choose a registered scenario benchmark");
    const { draft, digest } = readScenario(benchmark);
    if (input.expectedDigest && input.expectedDigest !== digest)
      throw new UserError("Scenario changed since review. Reopen this version before calibrating.");
    return {
      name: `scenario calibration ${benchmarkName}`,
      benchmark: benchmarkName,
      tasks: draft.tasks.slice(0, input.sample).map((task) => task.id),
      methods: [
        { name: "empty", agent: "empty" },
        { name: "wrong", agent: "empty" },
        { name: "oracle", agent: "oracle" },
      ],
      options: { scenarioControl: "v1" },
      seeds: 2,
      calibration: { noOracle: [], rescore: true },
      timeoutMin: 2,
    };
  };
  if (!input.requestId) return bench.submit(prepare());
  return bench.submitPrepared(
    {
      requestId: input.requestId,
      payloadDigest: contentDigest({
        operation: "scenario-calibration",
        benchmark: benchmarkName,
        request: { sample: input.sample, expectedDigest: input.expectedDigest },
      }),
    },
    prepare,
  );
}

function scenarioRescoreCheck(
  { job, trials }: BenchJobDetail,
  readRun: (id: string) => Run | null,
): { check: CalibrationCheck; pending: boolean } {
  const issues: string[] = [];
  const affected = new Set<string>();
  let pending = false;
  const runs = new Map<string, Run | null>();
  const solveIds = new Set(trials.map((trial) => trial.solveRunId));
  const verifyIds = new Set<string>();
  const issue = (reason: string, trial?: (typeof trials)[number]) => {
    issues.push(trial ? `${trial.task}/${trial.method}#${trial.seed}: ${reason}` : reason);
    if (trial) affected.add(trial.id);
  };
  if (!job.spec.calibration?.rescore) issue("Scenario calibration must request rescoring");
  if (job.spec.calibration?.noOracle.length)
    issue("Scenario calibration must check every reference control");
  if (job.state === "cancelled") issue("Calibration was cancelled");
  if (job.rescore?.state !== "done") issue("Requested rescoring has not finished");
  if (job.rescore?.note) issue(job.rescore.note);
  if (!trials.length) issue("No scenario controls were recorded");
  for (const trial of trials) {
    if (trial.state !== "done") issue("Control has not finished", trial);
    if (!trial.history.length) issue("No completed rescore was recorded", trial);
    for (const [index, scoring] of [...trial.history, trial].entries()) {
      const label = index === trial.history.length ? "latest scoring" : `scoring ${index + 1}`;
      if (!scoring.endedAt) issue(`${label} has no completion record`, trial);
      const outcome = scoring.outcome;
      if (outcome?.evaluation !== "valid" || outcome.execution !== "succeeded")
        issue(`${label} is not a valid, successful control`, trial);
      if (outcome?.score !== (trial.method === "oracle" ? 1 : 0) || outcome.maxScore !== 1)
        issue(`${label} does not have the expected control score`, trial);
      const id = scoring.verifyRunId;
      if (!id || solveIds.has(id) || verifyIds.has(id))
        issue(`${label} needs its own independent verification Run`, trial);
      if (id) verifyIds.add(id);
    }
    for (const id of [
      trial.solveRunId,
      ...trial.history.map((item) => item.verifyRunId),
      trial.verifyRunId,
    ]) {
      if (!id) {
        issue("A solve or verification Run is missing", trial);
        continue;
      }
      if (!runs.has(id)) runs.set(id, readRun(id));
      const run = runs.get(id);
      if (!run) {
        issue(`Run ${id} is missing`, trial);
        continue;
      }
      if (run.state !== "succeeded") issue(`Run ${id} did not succeed (${run.state})`, trial);
      if (run.cleanup !== "done" || run.lease?.state !== "released") {
        issue(`Run ${id}: cleanup ${run.cleanup}, lease ${run.lease?.state ?? "missing"}`, trial);
        if (run.cleanup === "pending" || (run.cleanup === "done" && run.lease?.state === "active"))
          pending = true;
      }
    }
  }
  return {
    pending,
    check: {
      name: "all scenario controls independently rescored",
      result: issues.length ? "failed" : "passed",
      detail: issues.length
        ? `${issues.slice(0, 5).join("; ")}${issues.length > 5 ? `; +${issues.length - 5} more issues` : ""}`
        : `${trials.length} controls have independent rescoring, valid expected scores and confirmed Run cleanup with released leases`,
      trials: [...affected],
    },
  };
}

export function scenarioCalibration(
  detail: BenchJobDetail,
  readRun: (id: string) => Run | null,
): ScenarioCalibration {
  const { job, trials, calibration } = detail;
  if (
    job.benchmarkSnapshot?.adapter !== "scenario" ||
    job.spec.options.scenarioControl !== "v1" ||
    !job.spec.calibration
  )
    throw new UserError("This job is not a scenario calibration");
  const wrong = trials.filter((trial) => trial.method === "wrong");
  const bad = wrong.filter(
    (trial) =>
      trial.state !== "done" ||
      trial.outcome?.evaluation !== "valid" ||
      trial.outcome.score !== 0 ||
      trial.outcome.cleanup !== "done",
  );
  const controls = new Map([
    ["empty", "empty"],
    ["wrong", "empty"],
    ["oracle", "oracle"],
  ]);
  const matrix =
    job.spec.seeds === 2 &&
    !job.spec.samplePlan &&
    job.spec.methods.length === 3 &&
    job.spec.methods.every((method) => controls.get(method.name) === method.agent) &&
    new Set(job.spec.methods.map((method) => method.name)).size === 3 &&
    job.spec.tasks.length > 0 &&
    trials.length === job.spec.tasks.length * 6 &&
    new Set(trials.map((trial) => `${trial.task}/${trial.method}/${trial.seed}`)).size ===
      trials.length &&
    trials.every(
      (trial) =>
        job.spec.tasks.includes(trial.task) &&
        controls.has(trial.method) &&
        (trial.seed === 1 || trial.seed === 2),
    );
  const rescoring = scenarioRescoreCheck(detail, readRun);
  const checks = [
    ...(calibration?.checks ?? []),
    rescoring.check,
    {
      name: "complete scenario control matrix",
      result: matrix ? ("passed" as const) : ("failed" as const),
      detail: matrix
        ? "Every sampled task has empty, wrong and reference controls with two independent repetitions"
        : "Expected empty, wrong and reference controls, each repeated twice for every sampled task",
      trials: [],
    },
    {
      name: "wrong outputs are rejected",
      result: !wrong.length
        ? ("not_run" as const)
        : bad.length
          ? ("failed" as const)
          : ("passed" as const),
      detail: !wrong.length
        ? "No negative controls were run"
        : bad.length
          ? `${bad.length}/${wrong.length} negative controls did not produce a valid zero with confirmed cleanup`
          : `${wrong.length} deliberately wrong submissions scored zero`,
      trials: bad.map((trial) => trial.id),
    },
  ];
  const done = calibration?.phase === "done" && !rescoring.pending;
  const digest = job.benchmarkSnapshot.config.digest;
  return {
    job: job.id,
    benchmark: job.spec.benchmark,
    digest: digest && /^[a-f0-9]{64}$/.test(digest) ? digest : null,
    phase: done ? "done" : "running",
    checks,
    passed: Boolean(
      done &&
        calibration?.calibrated &&
        matrix &&
        wrong.length &&
        !bad.length &&
        rescoring.check.result === "passed",
    ),
  };
}
