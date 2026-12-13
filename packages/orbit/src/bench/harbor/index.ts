// The built-in `harbor` adapter: lists Harbor task directories and runs them with Orbit's own
// runtime (orbit-runtime.ts). Benchmark-specific evidence lives in extensions.ts, never here.
import { join } from "node:path";
import type { AdapterRequest, ScoreResult } from "../../contracts/index.ts";
import type { AdapterHandlers } from "../adapter.ts";
import { HARBOR_EXTENSIONS } from "./extensions.ts";
import { harborReview, harborReward, harborSolveSpec, harborVerifySpec } from "./orbit-runtime.ts";
import {
  findHarborTasks,
  type HarborTask,
  harborOptions,
  harborTask,
  toBenchTask,
} from "./task.ts";

export {
  harborReview,
  harborReward,
  harborSolveSpec,
  harborVerifySpec,
} from "./orbit-runtime.ts";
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

export const harborAdapter: AdapterHandlers = {
  metrics: HARBOR_METRICS,
  tasks: (req) => listing(req).map(toBenchTask),
  info: (req) => {
    const opts = harborOptions(req.benchmark.config);
    const orgs = new Set(listing(req).map((t) => t.extension));
    const declared = HARBOR_EXTENSIONS.filter((e) => orgs.has(e.org) && e.capabilities);
    return {
      capabilities: {
        ...Object.assign({}, ...declared.map((e) => e.capabilities)),
        methods: ["oracle", "empty", "cli"],
        conditions: {
          Format: "Harbor task directories; each task's own environment and verifier",
          ...(opts.category ? { Category: `${opts.category} (declared at registration)` } : {}),
        },
        scoreKind: "scalar",
        rescore: "evidence",
        // Every Harbor task ships solution/solve.sh; tasks tagged with a partial oracle are skipped.
        calibration: { oracle: "max" },
      },
    };
  },
  solve: ({ benchmark, trial }) => {
    const t = harborTask(benchmark.path, trial.task, harborOptions(benchmark.config));
    return {
      spec: harborSolveSpec(t, trial.method, trial.staging, trial.timeoutMin),
      issues: t.deviations.map((d) => `deviation: ${d}`),
    };
  },
  verify: ({ benchmark, trial, solve }) => {
    const t = harborTask(benchmark.path, trial.task, harborOptions(benchmark.config));
    const { spec, missing } = harborVerifySpec(t, solve.output, trial.staging);
    return { spec, issues: missing.map((m) => `artifact not produced: ${m}`) };
  },
  score: async ({ benchmark, trial, solve, verify }) => {
    // Shared mode: the solve run's after phase collected /logs/verifier into output/after/.
    const sub = verify.run.spec.after ? "after" : "collected";
    const r = harborReward(join(verify.output, sub, "logs", "verifier"));
    const reply: ScoreResult = {
      ...r,
      maxScore: r.maxScore ?? 1,
      invalid: r.invalid ?? false,
      issues: r.issues ?? [],
      ...(r.score === null ? {} : { metrics: { resolved: r.score >= 1 ? 100 : 0 } }),
      review: harborReview(verify.output, sub),
    };
    let extension: string | null | undefined;
    const ctx = {
      task: trial.task,
      solve,
      reply,
      // A missing task source must not invalidate saved rewards.
      extension: () => {
        if (extension === undefined)
          try {
            extension = harborTask(
              benchmark.path,
              trial.task,
              harborOptions(benchmark.config),
            ).extension;
          } catch {
            extension = null;
          }
        return extension;
      },
    };
    for (const e of HARBOR_EXTENSIONS) await e.review?.(ctx);
    return reply;
  },
};
