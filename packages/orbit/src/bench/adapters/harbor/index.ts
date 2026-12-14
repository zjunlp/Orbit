// The built-in `harbor` adapter: lists Harbor task directories and runs them with the runtime the
// registration chose: legacy Orbit (orbit-runtime.ts) or the official Harbor Trial
// (official-runtime.ts). Never both, never a fallback. Benchmark-specific evidence lives in
// extensions.ts, never here.
import { join } from "node:path";
import { type AdapterRequest, isCliMethod, type ScoreResult } from "../../../contracts/index.ts";
import type { AdapterHandlers, ScoreReply, TrialRequest } from "../handlers.ts";
import { HARBOR_EXTENSIONS } from "./extensions.ts";
import { officialScore, officialSolve, TRIALS_DIR } from "./official-runtime.ts";
import { harborReview, harborSolveSpec, harborVerifySpec } from "./orbit-runtime.ts";
import { harborReward } from "./reward.ts";
import {
  findHarborTasks,
  type HarborTask,
  harborOptions,
  harborTask,
  toBenchTask,
} from "./task.ts";

export { harborReview, harborSolveSpec, harborVerifySpec } from "./orbit-runtime.ts";
export { harborReward } from "./reward.ts";
export { findHarborTasks, parseArtifacts, parseHarborTask } from "./task.ts";

/**
 * Terminal-Bench style: the headline is the resolution rate (reward 1, every test passing); the mean
 * reward also credits partial rewards of tasks that give them.
 */
const HARBOR_METRICS: AdapterHandlers["metrics"] = [
  {
    name: "resolved",
    label: "Resolved",
    description: "trials with the full reward (1)",
    unit: "%",
    range: [0, 100],
    primary: true,
  },
  { name: "score", label: "Reward", description: "mean reward, in percent of 1" },
];

/** Tasks parsed by `tasks`, reused by `info` for the same request. */
const listed = new WeakMap<AdapterRequest, HarborTask[]>();

function listing(req: AdapterRequest): HarborTask[] {
  const found =
    listed.get(req) ?? findHarborTasks(req.benchmark.path, harborOptions(req.benchmark.config));
  listed.set(req, found);
  return found;
}

export function harborSolve(req: TrialRequest, environmentEnv?: Record<string, string>) {
  const { benchmark, trial } = req;
  const opts = harborOptions(benchmark.config);
  const t = harborTask(benchmark.path, trial.task, opts);
  if (opts.runtime === "official") return officialSolve(t, req, opts, environmentEnv);
  return {
    spec: harborSolveSpec(t, trial.method, trial.staging, trial.timeoutMin),
    issues: t.deviations.map((d) => `deviation: ${d}`),
  };
}

export const harborAdapter: AdapterHandlers = {
  metrics: HARBOR_METRICS,
  tasks: (req) => listing(req).map(toBenchTask),
  info: (req) => {
    const opts = harborOptions(req.benchmark.config);
    const official = opts.runtime === "official";
    const orgs = new Set(listing(req).map((t) => t.extension));
    const declared = HARBOR_EXTENSIONS.filter((e) => orgs.has(e.org) && e.capabilities);
    return {
      capabilities: {
        ...Object.assign({}, ...declared.map((e) => e.capabilities)),
        methods: ["oracle", "empty", "cli"],
        ...(official ? { solveBackend: "process" as const } : {}),
        conditions: {
          Format: "Harbor task directories; each task's own environment and verifier",
          Runtime: official
            ? `official Harbor Trial per trial (Harbor verifies inside the Run)${opts.harborVersion ? ` · ${opts.harborVersion}` : ""}`
            : "Orbit's Harbor runtime",
          ...(opts.category ? { Category: `${opts.category} (declared at registration)` } : {}),
        },
        scoreKind: "scalar",
        // The official runner's verification cannot be repeated from Orbit's records yet.
        rescore: official ? "none" : "evidence",
        // Every Harbor task ships solution/solve.sh; tasks tagged with a partial oracle are skipped.
        calibration: { oracle: "max" },
      },
      // Harbor's `mean` metric: the mean reward over trials, a trial without a reward counting 0.
      official: {
        name: "Harbor mean reward",
        metric: "score",
        errors: "fail",
        unit: "sample",
        failValue: 0,
      },
    };
  },
  solve: harborSolve,
  verify: ({ benchmark, trial, solve }) => {
    const opts = harborOptions(benchmark.config);
    if (opts.runtime === "official") throw new Error("the official Harbor runner verifies itself");
    const t = harborTask(benchmark.path, trial.task, opts);
    const { spec, missing } = harborVerifySpec(t, solve.output, trial.staging);
    return { spec, issues: missing.map((m) => `artifact not produced: ${m}`) };
  },
  score: async ({ benchmark, trial, solve, verify }) => {
    const opts = harborOptions(benchmark.config);
    const source = () => {
      // A missing task source must not invalidate saved rewards.
      try {
        return harborTask(benchmark.path, trial.task, opts);
      } catch {
        return null;
      }
    };
    let r: ScoreReply;
    if (opts.runtime === "official")
      r = await officialScore(source(), trial.id, solve, isCliMethod(trial.method));
    else {
      // Shared mode: the solve run's after phase collected /logs/verifier into output/after/.
      const sub = verify.run.spec.after ? "after" : "collected";
      r = harborReward(join(verify.output, sub, "logs", "verifier"));
      r.review = harborReview(verify.output, sub);
      if (r.score !== null) r.metrics = { resolved: r.score >= 1 ? 100 : 0 };
    }
    const reply: ScoreResult = {
      ...r,
      maxScore: r.maxScore ?? 1,
      invalid: r.invalid ?? false,
      issues: r.issues ?? [],
    };
    let extension: string | null | undefined;
    const ctx = {
      task: trial.task,
      solve,
      reply,
      officialArtifacts:
        opts.runtime === "official" ? join(TRIALS_DIR, trial.id, "artifacts") : undefined,
      // A missing task source must not invalidate saved rewards.
      extension: () => {
        if (extension === undefined) extension = source()?.extension ?? null;
        return extension;
      },
    };
    for (const e of HARBOR_EXTENSIONS) await e.review?.(ctx);
    return reply;
  },
};
