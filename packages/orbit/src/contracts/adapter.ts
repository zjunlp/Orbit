import { z } from "zod";
import { Episode, FailureKind, Review, TrialVerification } from "./bench.ts";
import {
  BenchCapabilities,
  BenchTask,
  MetricSpec,
  OfficialRule,
  ResourceOverride,
} from "./benchmark.ts";
import { CandidateInput } from "./candidate.ts";
import { EnvName } from "./common.ts";
import {
  BatchEpisode,
  EpisodeSample,
  ResolvedBinding,
  SampleIdentity,
  SamplePlan,
  SolveBatch,
} from "./embodied.ts";
import { Method } from "./method.ts";
import { Run } from "./runs.ts";

const MetricSpecs = z
  .array(MetricSpec)
  .max(20)
  .refine((ms) => new Set(ms.map((m) => m.name)).size === ms.length, "metric names must be unique")
  .refine((ms) => ms.filter((m) => m.primary).length <= 1, "at most one primary metric");

/** Per-trial metric values; non-finite values are dropped. */
const MetricValues = z
  .record(z.string(), z.number().nullable())
  .transform((r) =>
    Object.fromEntries(
      Object.entries(r).filter((e): e is [string, number] => Number.isFinite(e[1])),
    ),
  );

export const ADAPTER_PROTOCOL = 1;
export const AdapterOp = z.enum([
  "tasks",
  "validate-plan",
  "validate-seed-submission",
  "solve",
  "verify",
  "score",
]);
export type AdapterOp = z.infer<typeof AdapterOp>;

/** RunSpec fields Orbit sets itself; an adapter's run spec may not contain them. */
export const ORBIT_OWNED_SPEC_FIELDS = [
  "name",
  "group",
  "params",
  "project",
  "snapshot",
  "auth",
  "agentBundle",
  "agentBundleDigest",
  "agentOptions",
  "agentPin",
  "inputPins",
  "solveInputs",
  "manual",
  "agent",
  "parentId",
  "priority",
  "workload",
  "passEnv",
] as const;

const OWNED_FIELDS = [...ORBIT_OWNED_SPEC_FIELDS, "after.passEnv"].join(", ");

function hasOwnedAfterField(s: Record<string, unknown>): boolean {
  const after = s.after;
  return typeof after === "object" && after !== null && "passEnv" in after;
}

/** A stdio server launched by the Agent inside its run, never by the daemon. */
export const AgentTool = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  command: z
    .array(z.string())
    .min(1)
    .refine((a) => Boolean(a[0]), "command must name a program"),
  env: z.record(EnvName, z.string()).optional(),
});
export type AgentTool = z.infer<typeof AgentTool>;
export const AgentTools = z
  .array(AgentTool)
  .max(8)
  .refine(
    (tools) => new Set(tools.map((t) => t.name)).size === tools.length,
    "tool names must be unique",
  );

/**
 * A run as an adapter describes it: RunSpec fields (validated as a RunSpec once Orbit has added its
 * own) with either `command`, or `agentTask` for Agent methods, which Orbit turns into the method's
 * Agent CLI command with its auth and bundle.
 */
export const AdapterRunSpec = z
  .looseObject({
    command: z.array(z.string()).min(1).optional(),
    agentTask: z
      .object({
        instruction: z.string().min(1),
        input: CandidateInput.optional(),
        tools: AgentTools.optional(),
        /** Prefix for the resolved Agent CLI argv, executed after any harness installation. */
        wrapper: z.array(z.string()).min(1).optional(),
      })
      .optional(),
  })
  .refine((s) => !ORBIT_OWNED_SPEC_FIELDS.some((k) => k in s) && !hasOwnedAfterField(s), {
    message: `adapter run specs may not set ${OWNED_FIELDS}`,
  })
  .superRefine((spec, ctx) => {
    // A role's GPUs are wired into that service's container, which only exists next to a docker run.
    // (Runs with services already stay on the submitting node; a host-path mount changes nothing.)
    const s = spec as { services?: { role?: string }[]; backend?: string };
    if (!s.services?.some((x) => x.role !== undefined)) return;
    if (s.backend === "process")
      ctx.addIssue({ code: "custom", message: "services with a role need the docker backend" });
  })
  .refine((s) => Boolean(s.command) !== Boolean(s.agentTask), {
    message: "an adapter run spec needs exactly one of command or agentTask",
  });
export type AdapterRunSpec = z.infer<typeof AdapterRunSpec>;

export const AdapterRunRef = z.object({
  run: Run,
  /** Host path of the run's output directory (`$ORBIT_OUTPUT`). */
  output: z.string(),
});
export type AdapterRunRef = z.infer<typeof AdapterRunRef>;

/** Request on the adapter's stdin; `trial` from `solve` on, `solve` from `verify`, `verify` for `score`. */
export const AdapterTrial = z
  .object({
    id: z.string(),
    task: z.string(),
    method: Method,
    sample: EpisodeSample.optional(),
    binding: ResolvedBinding.optional(),
    batch: BatchEpisode.optional(),
    /** Job options (`orbit bench run --option key=value`). */
    options: z.record(z.string(), z.string()),
    timeoutMin: z.number().positive().optional(),
    /** Resolved solve overrides, also needed by native runners that launch containers. */
    resources: ResourceOverride.optional(),
    /** Private per-trial host directory for files mounted into the runs; removed with the trial. */
    staging: z.string(),
    /** The method's auth profile uses the host network (for runners that start containers). */
    hostNetwork: z.boolean(),
  })
  .and(SampleIdentity);
export const AdapterSolveBatch = z.object({
  plan: SolveBatch,
  trials: z.array(AdapterTrial).min(1).max(256),
});
export type AdapterSolveBatch = z.infer<typeof AdapterSolveBatch>;
export const AdapterSeedSubmission = z.object({
  tasks: z.array(z.string()).min(1),
  seeds: z.number().int().positive(),
  options: z.record(z.string(), z.string()),
});
export type AdapterSeedSubmission = z.infer<typeof AdapterSeedSubmission>;
export const AdapterRequest = z.object({
  protocol: z.literal(ADAPTER_PROTOCOL),
  op: AdapterOp,
  benchmark: z.object({
    name: z.string(),
    path: z.string(),
    config: z.record(z.string(), z.string()),
  }),
  trial: AdapterTrial.optional(),
  samplePlan: SamplePlan.optional(),
  seedSubmission: AdapterSeedSubmission.optional(),
  batch: AdapterSolveBatch.optional(),
  solve: AdapterRunRef.optional(),
  verify: AdapterRunRef.optional(),
});
export type AdapterRequest = z.infer<typeof AdapterRequest>;

export const AdapterTasksResponse = z.object({
  /** Host inputs declared by the trusted adapter. Orbit computes the hashes. */
  contentFiles: z
    .object({
      shared: z.array(z.string().startsWith("/")).min(1),
      tasks: z.record(z.string(), z.string().startsWith("/")).optional(),
    })
    .optional(),
  tasks: z.array(BenchTask).superRefine((tasks, ctx) => {
    const seen = new Set<string>();
    for (const [index, task] of tasks.entries()) {
      if (seen.has(task.id)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `duplicate task ID: ${task.id}`,
        });
        return;
      }
      seen.add(task.id);
    }
  }),
  metrics: MetricSpecs.default([]),
  capabilities: BenchCapabilities.optional(),
  /** The adapter checks the full SamplePlan against its native reset rules. */
  validateSamplePlan: z.literal(true).optional(),
  /** The adapter checks a seed-based job before any trials are created. */
  validateSeedSubmission: z.literal(true).optional(),
  /** The benchmark's own aggregation rule, reported next to Orbit's valid-only view. */
  official: OfficialRule.optional(),
});
export type AdapterTasksResponse = z.infer<typeof AdapterTasksResponse>;
export type AdapterTasksResponseInput = z.input<typeof AdapterTasksResponse>;
export const AdapterPlanResponse = z.object({ ok: z.literal(true) });
export const AdapterSpecResponse = z.object({
  spec: AdapterRunSpec,
  /** Recorded on the trial (e.g. artifacts the solve run did not produce). */
  issues: z.array(z.string()).default([]),
  /**
   * Solve only: the solve Run's upstream runner performs the benchmark's own verification, so Orbit
   * scores from the solve Run and starts no verify Run.
   */
  verification: TrialVerification.extend({ by: z.literal("runner") }).optional(),
});
export type AdapterSpecResponse = z.input<typeof AdapterSpecResponse>;

/** `score`: `invalid` when the verifier could not produce a trustworthy score. */
export const ScoreResult = z.object({
  score: z.number().nullable(),
  maxScore: z.number().positive().default(1),
  invalid: z.boolean().default(false),
  issues: z.array(z.string()).default([]),
  review: Review.optional(),
  /** Values of declared metrics (other than `score`); undeclared names are kept but not shown. */
  metrics: MetricValues.optional(),
  /** Why the score is not trustworthy (with `invalid`), from the closed set. */
  failure: FailureKind.optional(),
  /** How an interactive episode ended. */
  episode: Episode.optional(),
});
export type ScoreResult = z.infer<typeof ScoreResult>;
