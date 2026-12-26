// The official Harbor runtime: one Orbit Trial runs one official Harbor Trial (`Trial.create()` /
// `trial.run()` in assets/python/orbit_harbor_trial.py) inside one process Run. Harbor keeps its task
// semantics, environments, agent protocol and verifier; Orbit keeps the lease, the docker shim that
// labels and binds every compose project to it, cleanup, validity and evidence. The runner verifies
// inside the Run, so Orbit starts no verify Run and imports Harbor's result instead.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { runAgentDir } from "../../../config/paths.ts";
import {
  type AdapterRunRef,
  type FailureKind,
  isCliMethod,
  type ScoreResult,
} from "../../../contracts/index.ts";
import { packageLayout } from "../../../lib/package.ts";
import { agentResponse } from "../../../sessions/index.ts";
import type { RunDescription, ScoreReply, TrialRequest } from "../handlers.ts";
import type { ComposePlan } from "./compose.ts";
import { extensionOf } from "./extensions.ts";
import { harborReward, rewardScaleIssue } from "./reward.ts";
import type { HarborRegistration, HarborTask } from "./task.ts";

const RUNNER = "orbit_harbor_trial.py";
/** Harbor writes trials under `$ORBIT_OUTPUT/<TRIALS_DIR>/<trial name>`. */
export const TRIALS_DIR = "harbor";
/** The runner process itself (Python, Harbor, compose clients), next to its environments. */
const RUNNER_MEM_GB = 1;
/** Harbor's default agent setup limit, inside Orbit's outer deadline. */
const HARBOR_AGENT_SETUP_SEC = 360;

/**
 * Stands for the instruction in the Agent argv Orbit renders. The runner substitutes the instruction
 * Harbor gives its agent, so the Harness sees exactly what Harbor would pass (also per step).
 */
export const INSTRUCTION_SENTINEL = "__ORBIT_HARBOR_INSTRUCTION__";

/**
 * Orbit method → Harbor agent. Reference and empty methods use Harbor's own `oracle` and `nop`; a
 * CLI Agent runs as Orbit's connector agent (`orbit`): the same Harness, home and credentials Orbit
 * prepares for its own runs, executed inside Harbor's environment.
 */
function harborAgent(method: TrialRequest["trial"]["method"]): "oracle" | "nop" | "orbit" {
  if (method.agent === "oracle") return "oracle";
  if (method.agent === "empty") return "nop";
  if (isCliMethod(method)) return "orbit";
  throw new Error(`the official Harbor runtime does not run ${method.agent} methods`);
}

export function runnerScript(): string {
  const file = join(packageLayout().assets, "python", RUNNER);
  try {
    if (realpathSync(file) === file) {
      const info = statSync(file);
      if (info.isFile() && info.size > 0) return file;
    }
  } catch {}
  throw new Error(`Harbor runner unavailable at ${file}. Reinstall the complete Orbit package.`);
}

/** Unbounded services, including Harbor's egress sidecar, count as 1 CPU / 1 GB each. */
function phaseResources(env: HarborTask["env"], compose: ComposePlan | null, egress: boolean) {
  const services = compose?.services ?? [];
  return {
    cpus:
      Math.max(env.cpus, compose?.mainCpus ?? 0) +
      services.reduce((n, s) => n + (s.cpus ?? 1), 0) +
      Number(egress),
    memGB:
      Math.max(env.memGB, compose?.mainMemGB ?? 0) +
      services.reduce((n, s) => n + (s.memGB ?? 1), 0) +
      Number(egress),
    gpus: env.gpus,
  };
}

/** The final step releases its agent environment before starting the separate verifier. */
export function trialResources(t: HarborTask) {
  const separate = t.verifier.mode === "separate";
  const solve = phaseResources(
    t.env,
    t.compose,
    !t.env.network || (!separate && !t.verifier.network),
  );
  const verify = separate
    ? phaseResources(t.verifier, t.verifier.compose, !t.verifier.network)
    : { cpus: 0, memGB: 0, gpus: 0 };
  const models = [...new Set([...(t.env.gpuModels ?? []), ...(t.verifier.gpuModels ?? [])])];
  // A step before the last one verifies while the agent environment stays up: both at once.
  const both = overlapping(t);
  return {
    cpus: both ? solve.cpus + verify.cpus : Math.max(solve.cpus, verify.cpus),
    memGB:
      (both ? solve.memGB + verify.memGB : Math.max(solve.memGB, verify.memGB)) + RUNNER_MEM_GB,
    gpus: both ? solve.gpus + verify.gpus : Math.max(solve.gpus, verify.gpus),
    ...(models.length ? { gpuModels: models } : {}),
  };
}

/** Whether a separate verifier environment can run next to the agent environment. */
const overlapping = (t: HarborTask) => t.steps > 1 && t.verifier.mode === "separate";

export function officialSolve(
  t: HarborTask,
  req: TrialRequest,
  opts: HarborRegistration,
  environmentEnv?: Record<string, string>,
) {
  const { trial } = req;
  const agent = harborAgent(trial.method);
  const script = runnerScript();
  mkdirSync(trial.staging, { recursive: true });
  const request = join(trial.staging, "harbor-trial.json");
  writeFileSync(
    request,
    `${JSON.stringify(
      {
        taskPath: t.dir,
        environmentEnv,
        verifierProxy: opts.verifierProxy,
        verifierUvMirror: opts.verifierUvMirror,
        verifierUvArchive: opts.verifierUvArchive,
        requireCtrf: opts.requireCtrf === "true" || undefined,
        recorder: extensionOf(t.extension)?.recorder?.(t.compose?.services ?? [], trial.staging),
        trialName: trial.id,
        harborVersion: opts.harborVersion,
        trialsDir: TRIALS_DIR,
        agent: {
          name: agent,
          ...(agent === "orbit" ? { instructionSentinel: INSTRUCTION_SENTINEL } : {}),
          ...(trial.timeoutMin ? { overrideTimeoutSec: trial.timeoutMin * 60 } : {}),
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  // Per-step limits are Harbor's; each step gets at most the task's (or default) limits here.
  const phases = Math.max(1, t.steps);
  const agentSec = phases * (trial.timeoutMin ? trial.timeoutMin * 60 : (t.agentTimeoutSec ?? 600));
  const verifierSec = phases * (t.verifierTimeoutSec ?? 600);
  // Harbor applies the task build timeout to every independent environment start.
  const buildSec = t.buildTimeoutSec * (t.verifier.mode === "separate" ? 1 + phases : 1);
  const runner = [opts.harborPython, "-I", script, request];
  const spec: RunDescription = {
    backend: "process",
    // Orbit appends the Harness argv (with its auth, bundle and network) after the runner's own.
    ...(agent === "orbit"
      ? { agentTask: { instruction: INSTRUCTION_SENTINEL, wrapper: [...runner, "--"] } }
      : { command: runner }),
    composeProjects: overlapping(t) ? "concurrent" : "sequential",
    resources: trialResources(t),
    // Harbor enforces the task's own limits; Orbit's deadline only bounds a stuck runner.
    timeoutMin: Math.ceil((agentSec + verifierSec + buildSec + HARBOR_AGENT_SETUP_SEC) / 60) + 10,
  };
  return {
    spec,
    issues: [
      ...t.deviations.map((d) => `deviation: ${d}`),
      ...(trial.timeoutMin ? [`agent timeout overridden to ${trial.timeoutMin} min`] : []),
    ],
    verification: { by: "runner" as const, environment: t.verifier.mode },
  };
}

interface Summary {
  state?: string;
  error?: string;
  runtime?: Record<string, string | null>;
  verifierMode?: string | null;
  rewards?: Record<string, unknown> | null;
  /** Every recorded exception: trial-level first, then steps in order. */
  exceptions?: HarborException[];
  /** Summaries written before `exceptions`: the trial-level exception only. */
  exception?: HarborException | null;
  /** Harbor's own judgement (`TrialResult.reward_valid`). */
  rewardValid?: boolean;
}

/** Harbor exceptions that end the Agent phase but keep the reward. */
const AGENT_STOPS = new Set(["AgentTimeoutError", "NonZeroAgentExitCodeError"]);

interface HarborException {
  type: string;
  message: string;
  known: boolean;
  policy: { shouldGrade: boolean; hasValidReward: boolean };
  /** The step that recorded it (multi-step trials). */
  step?: string;
}

/** Failure kinds for Harbor's exception types without a valid reward (the type name decides). */
function failureOf(type: string): FailureKind {
  if (/Verifier|Reward/.test(type)) return "scorer_error";
  if (/Auth|Model|Api|RateLimit|Budget|PermissionDenied|NotFound|BadRequest/.test(type))
    return "model_unavailable";
  if (/AgentSetup|AgentVersion/.test(type)) return "agent_install";
  return "infra";
}

const pickReward = (rewards: Record<string, unknown>): number | null => {
  const keys = Object.keys(rewards);
  const v =
    "reward" in rewards ? rewards.reward : keys.length === 1 ? rewards[keys[0] as string] : null;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
};

/**
 * Harbor's result as an Orbit score. Orbit's own facts (cancel, loss, deadline, OOM) are classified
 * before this runs; here any recorded exception (of the trial or of a step) that Harbor does not
 * classify, or that leaves no valid reward, makes the trial invalid, and a reward needs the verifier
 * mode the task declared.
 */
export async function officialScore(
  t: HarborTask | null,
  trial: string,
  solve: AdapterRunRef,
  /** The trial ran an Orbit Harness through the `orbit` connector. */
  connector = false,
): Promise<ScoreReply> {
  const dir = join(solve.output, TRIALS_DIR, trial);
  const bad = (issue: string, failure: FailureKind): ScoreReply => ({
    score: null,
    maxScore: 1,
    invalid: true,
    issues: [issue],
    failure,
    review: review(solve.output, dir),
  });
  let s: Summary;
  try {
    s = JSON.parse(readFileSync(join(dir, "orbit-harbor.json"), "utf8")) as Summary;
  } catch {
    return bad("the Harbor runner left no summary", "infra");
  }
  if (s.state !== "finished")
    return bad(
      `the Harbor runner did not finish: ${s.state}${s.error ? ` (${s.error})` : ""}`,
      "infra",
    );
  const issues: string[] = [];
  const exceptions = s.exceptions ?? (s.exception ? [s.exception] : []);
  // Harbor keeps the reward when the Agent phase stops (timeout, non-zero exit). For an Orbit
  // Harness that never got a model response (an unreachable or refusing endpoint keeps a CLI
  // retrying until the limit), that reward does not measure the Agent.
  const stopped = exceptions.find((e) => AGENT_STOPS.has(e.type));
  const requiresAtif = solve.run.transcript?.source?.format === "atif";
  if (connector && (stopped || requiresAtif)) {
    const response = await agentResponse(runAgentDir(solve.output), solve.run.transcript).catch(
      () => null,
    );
    if (response?.workspaceError) return bad("Workspace Agent exited with an error", "infra");
    const responded = response?.responded ?? null;
    if (responded === false)
      return bad(
        `Harbor ${stopped?.type ?? "finished"} before the Agent got any model response; check the model endpoint`,
        "model_unavailable",
      );
    if (responded === null && requiresAtif)
      return bad("missing or unreadable declared Agent ATIF trajectory", "infra");
    if (responded === null)
      issues.push("no readable Agent session shows whether the model responded");
  }
  for (const e of exceptions) {
    const where = e.step === undefined ? "" : `step ${e.step}: `;
    const what = `Harbor ${where}${e.type}: ${e.message.split("\n")[0]?.slice(0, 300)}`;
    if (!e.known) return bad(`${what} (not classified by Harbor; not trusted)`, "infra");
    if (!e.policy.hasValidReward) return bad(what, failureOf(e.type));
    issues.push(what);
  }
  if (t && s.verifierMode && s.verifierMode !== t.verifier.mode)
    return bad(
      `Harbor verified in ${s.verifierMode} mode; the task declares ${t.verifier.mode}`,
      "scorer_error",
    );
  if (!s.rewards) return bad("the Harbor verifier produced no reward", "scorer_error");
  if (s.rewardValid === false) return bad("Harbor marks the reward invalid", "scorer_error");
  const score = pickReward(s.rewards);
  if (score === null)
    return bad(
      `Harbor rewards have no single numeric reward (keys: ${Object.keys(s.rewards).join(", ")})`,
      "scorer_error",
    );
  const scale = rewardScaleIssue(score);
  if (scale) return bad(scale, "scorer_error");
  // The verifier's own report of a failed infrastructure or grader beside its reward (Embodied First
  // Exam's `infra_error`, TextArena's unreachable game server) reads as in Orbit's runtime.
  const verifier = join(dir, "verifier");
  if (["reward.json", "reward.txt"].some((f) => existsSync(join(verifier, f)))) {
    const own = harborReward(verifier);
    if (own.invalid)
      return bad(
        own.issues?.[0] ?? "the verifier reported a failure",
        own.failure ?? "scorer_error",
      );
    issues.push(...(own.issues ?? []));
  }
  const r = review(solve.output, dir);
  r.details = {
    ...r.details,
    rewards: JSON.stringify(s.rewards),
    runtime: `Harbor ${s.runtime?.harbor ?? "unknown"} (Python ${s.runtime?.python ?? "?"})`,
  };
  return {
    score,
    maxScore: 1,
    invalid: false,
    issues,
    metrics: { resolved: score >= 1 ? 100 : 0 },
    review: r,
  };
}

function review(output: string, dir: string): NonNullable<ScoreResult["review"]> {
  const files: NonNullable<ScoreResult["review"]>["files"] = [];
  const add = (label: string, path: string, kind?: "json" | "text") => {
    if (existsSync(join(dir, path)))
      files.push({
        label,
        phase: "solve",
        path: relative(output, join(dir, path)),
        ...(kind ? { kind } : {}),
      });
  };
  add("Test output", "verifier/test-stdout.txt", "text");
  add("Reward", "verifier/reward.json", "json");
  add("Reward", "verifier/reward.txt", "text");
  add("Harbor result", "result.json", "json");
  add("Artifact manifest", "artifacts/manifest.json", "json");
  add("Harbor trial log", "trial.log", "text");
  const details: Record<string, string> = {};
  try {
    const digest = JSON.parse(readFileSync(join(dir, "lock.json"), "utf8"))?.task?.digest;
    if (typeof digest === "string" && /^sha256:[0-9a-f]{64}$/.test(digest))
      details.taskDigest = digest;
  } catch {
    // Older Trials and failed setups may have no lock. The verifier still decides the reward.
  }
  return { files, items: [], details };
}
