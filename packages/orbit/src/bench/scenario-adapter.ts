import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AdapterRequest, BenchTask } from "../contracts/index.ts";
import type { AdapterHandlers, RunDescription, TrialRequest } from "./adapter.ts";
import { SCENARIO_RUNTIME } from "./scenario-runtime.ts";
import { readScenario, SCENARIO_RUNTIME_DIGEST } from "./scenarios.ts";

function selected(req: TrialRequest) {
  const frozen = readScenario(req.benchmark);
  const task = frozen.draft.tasks.find((item) => item.id === req.trial.task);
  if (!task) throw new Error(`Unknown scenario task: ${req.trial.task}`);
  if (Object.keys(req.trial.options).some((key) => key !== "scenarioControl"))
    throw new Error("Scenario tasks do not accept runtime overrides");
  return { ...frozen, task };
}

function base(image: string): RunDescription {
  return {
    image,
    resources: { cpus: 1, memGB: 1, gpus: 0 },
    network: false,
    timeoutMin: 5,
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    mounts: [],
  };
}

function payload(req: TrialRequest, frozen: ReturnType<typeof selected>): string {
  mkdirSync(req.trial.staging, { recursive: true, mode: 0o700 });
  const path = join(req.trial.staging, "scenario-private.json");
  writeFileSync(
    path,
    JSON.stringify({
      scenarioDigest: frozen.digest,
      task: frozen.task.id,
      expected: frozen.task.expected,
    }),
    { mode: 0o600 },
  );
  return path;
}

function runtime(req: TrialRequest): string {
  mkdirSync(req.trial.staging, { recursive: true, mode: 0o700 });
  const file = join(req.trial.staging, "scenario-runtime.py");
  writeFileSync(file, SCENARIO_RUNTIME, { mode: 0o600 });
  return file;
}

const Result = z.strictObject({
  scenarioDigest: z.string(),
  task: z.string(),
  checks: z.array(z.strictObject({ path: z.string(), passed: z.boolean(), detail: z.string() })),
  score: z.number().int().min(0).max(1),
  invalid: z.literal(false),
});

export const scenarioAdapter: AdapterHandlers = {
  tasks(req): BenchTask[] {
    return readScenario(req.benchmark).draft.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      supported: true,
      reason: "",
      tags: { suite: "practice", oracle: "full" },
    }));
  },
  info(req: AdapterRequest) {
    const { draft, digest } = readScenario(req.benchmark);
    return {
      capabilities: {
        methods: ["empty", "oracle", "cli"],
        scoreKind: "binary",
        rescore: "score",
        calibration: {
          empty: "min",
          oracle: "max",
          repeat: "exact",
          rescore: "exact",
          seedsVary: false,
        },
        conditions: {
          scenarioDigest: digest,
          runtimeDigest: SCENARIO_RUNTIME_DIGEST,
          image: draft.image,
          scope:
            "Generated/authored practice; reference-output replay does not establish task solvability or held-out improvement",
        },
        identity: {
          id: `scenario-${digest.slice(0, 55)}`,
          name: draft.title,
          version: digest,
        },
        taxonomy: {
          domains: ["software"],
          taskTypes: ["information-processing"],
          targets: ["tool-use", "instruction-following"],
          modalities: ["text", "structured-data"],
          interfaces: ["terminal", "file-edit"],
          platforms: ["software-system"],
          world: ["controlled"],
          scoringEvidence: ["artifact"],
          scoringMethods: ["rule-check"],
        },
      },
    };
  },
  solve(req) {
    const frozen = selected(req);
    const spec = base(frozen.draft.image);
    const method = req.trial.method;
    if (method.agent === "empty" || method.agent === "oracle") {
      const mode =
        method.agent === "oracle"
          ? "oracle"
          : method.name === "wrong" && req.trial.options.scenarioControl === "v1"
            ? "wrong"
            : "empty";
      return {
        spec: {
          ...spec,
          command: ["python3", "/scenario/runtime.py", mode, "/scenario/private.json"],
          mounts: [
            { source: runtime(req), target: "/scenario/runtime.py", mode: "ro" },
            { source: payload(req, frozen), target: "/scenario/private.json", mode: "ro" },
          ],
        },
      };
    }
    if (method.agent === "external" || method.agent === "policy")
      throw new Error("Scenario practice supports CLI Agents and calibration controls");
    const inputDir = join(req.trial.staging, "scenario-input");
    mkdirSync(inputDir, { recursive: true, mode: 0o700 });
    for (const file of frozen.task.inputs) {
      const path = join(inputDir, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, file.content, { mode: 0o600 });
    }
    return {
      spec: {
        ...spec,
        network: true,
        agentTask: {
          instruction: `${frozen.task.instruction}\n\nInput files are read-only under /scenario/input. Write these output files under $ORBIT_OUTPUT: ${frozen.task.expected.map((file) => file.path).join(", ")}. Your work is checked independently after the run.`,
        },
        mounts: [{ source: inputDir, target: "/scenario/input", mode: "ro" }],
      },
    };
  },
  verify(req) {
    const frozen = selected(req);
    return {
      spec: {
        ...base(frozen.draft.image),
        command: [
          "python3",
          "/scenario/runtime.py",
          "verify",
          "/scenario/private.json",
          "/submission",
        ],
        mounts: [
          { source: runtime(req), target: "/scenario/runtime.py", mode: "ro" },
          { source: payload(req, frozen), target: "/scenario/private.json", mode: "ro" },
          { source: req.solve.output, target: "/submission", mode: "ro" },
        ],
        timeoutMin: 2,
      },
    };
  },
  score(req) {
    try {
      const frozen = selected(req);
      const file = join(req.verify.output, "result.json");
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 128 * 1024)
        throw new Error("Missing or oversized verifier result");
      const result = Result.parse(JSON.parse(readFileSync(file, "utf8")));
      if (
        result.scenarioDigest !== frozen.digest ||
        result.task !== frozen.task.id ||
        result.checks.length !== frozen.task.expected.length ||
        result.checks.some((check, index) => check.path !== frozen.task.expected[index]?.path) ||
        result.score !== Number(result.checks.every((check) => check.passed))
      )
        throw new Error("Verifier result does not match the frozen scenario checks");
      return {
        score: result.score,
        maxScore: 1,
        invalid: false,
        issues: [],
        review: {
          details: { scenarioDigest: frozen.digest },
          files: [{ label: "Output checks", phase: "verify", path: "result.json", kind: "json" }],
          items: result.checks.map((check) => ({
            criterion: check.path,
            score: Number(check.passed),
            maxScore: 1,
            weight: 1,
            reasoning: check.detail,
          })),
        },
      };
    } catch (error) {
      return {
        score: null,
        maxScore: 1,
        invalid: true,
        failure: "scorer_error",
        issues: [error instanceof Error ? error.message : String(error)],
      };
    }
  },
};
