// The built-in Harbor adapter runs one official Trial per attempt.
import { join } from "node:path";
import { type AdapterRequest, isCliMethod, type ScoreResult } from "../../../contracts/index.ts";
import type { AdapterHandlers, TrialRequest } from "../handlers.ts";
import { HARBOR_EXTENSIONS } from "./extensions.ts";
import { officialScore, officialSolve, runnerScript, TRIALS_DIR } from "./official-runtime.ts";
import {
  findHarborTasks,
  type HarborTask,
  harborOptions,
  harborTask,
  toBenchTask,
} from "./task.ts";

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
  return officialSolve(t, req, opts, environmentEnv);
}

export const harborAdapter: AdapterHandlers = {
  metrics: HARBOR_METRICS,
  tasks: (req) => {
    // Keep space for the rest of the listing under the adapter's 64 MiB reply limit.
    const prompts = { root: req.benchmark.path, remaining: 32 * 1024 ** 2 };
    return listing(req).map((task) => toBenchTask(task, prompts));
  },
  info: (req) => {
    const opts = harborOptions(req.benchmark.config);
    const orgs = new Set(listing(req).map((t) => t.extension));
    const declared = HARBOR_EXTENSIONS.filter((e) => orgs.has(e.org) && e.capabilities);
    return {
      contentFiles: {
        shared: [runnerScript()],
        tasks: Object.fromEntries(listing(req).map((task) => [task.id, task.dir])),
      },
      capabilities: {
        ...Object.assign({}, ...declared.map((e) => e.capabilities)),
        methods: ["oracle", "empty", "cli"],
        solveBackend: "process",
        conditions: {
          Format: "Harbor task directories; each task's own environment and verifier",
          Runtime: `official Harbor Trial per trial (Harbor verifies inside the Run)${opts.harborVersion ? ` · ${opts.harborVersion}` : ""}`,
          ...(opts.verifierProxy ? { "Verifier proxy": "configured" } : {}),
          ...(opts.verifierUvMirror ? { "Verifier uv mirror": "configured" } : {}),
          ...(opts.verifierUvArchive
            ? { "Verifier uv cache": "0.9.5 Linux x86_64 (verification only)" }
            : {}),
          ...(opts.requireCtrf ? { "Verifier evidence": "nonempty CTRF report required" } : {}),
          ...(opts.category ? { Category: `${opts.category} (declared at registration)` } : {}),
        },
        scoreKind: "scalar",
        // The official runner's verification cannot be repeated from Orbit's records yet.
        rescore: "none",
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
  verify: () => {
    throw new Error("the official Harbor runner verifies itself");
  },
  score: async ({ benchmark, trial, solve }) => {
    const opts = harborOptions(benchmark.config);
    let task: HarborTask | null = null;
    try {
      task = harborTask(benchmark.path, trial.task, opts);
    } catch {
      // A missing task source must not invalidate saved rewards.
    }
    const r = await officialScore(task, trial.id, solve, isCliMethod(trial.method));
    const reply: ScoreResult = {
      ...r,
      maxScore: r.maxScore ?? 1,
      invalid: r.invalid ?? false,
      issues: r.issues ?? [],
    };
    const ctx = {
      task: trial.task,
      solve,
      reply,
      officialArtifacts: join(TRIALS_DIR, trial.id, "artifacts"),
      extension: task?.extension ?? null,
    };
    for (const e of HARBOR_EXTENSIONS) await e.review?.(ctx);
    return reply;
  },
};
