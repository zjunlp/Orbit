// Evaluation (design §7): submissions and calibration requests, BenchJobs, Trials and their
// outcomes, reviews, reports, timelines, comparisons and the catalog views over them.
import { z } from "zod";
import {
  BenchCapabilities,
  BenchIdentity,
  Benchmark,
  BenchTaxonomy,
  MetricSpec,
  OfficialRule,
  ResourceOverride,
} from "./benchmark.ts";
import { FeedbackRef } from "./candidate.ts";
import { ProfileName } from "./common.ts";
import { ExperimentDataset } from "./datasets.ts";
import {
  BatchEpisode,
  ContentDigest,
  ResolvedBinding,
  SampleIdentity,
  SamplePlan,
} from "./embodied.ts";
import { Folder } from "./folders.ts";
import { Method, MethodLineage, MethodRevision } from "./method.ts";
import {
  AfterStatus,
  CheckpointPolicy,
  InputPin,
  isTerminal,
  type RunCompletion,
  RunPhase,
  RunTokens,
  RunUsage,
  SchedulingDecision,
  SchedulingWorkload,
  TokenUsage,
} from "./runs.ts";
import { TaskFileInput, TaskFileRecord, TaskSetDigest } from "./task-sets.ts";

/**
 * Marks a calibration job (design §7.7), fixed at submission: tasks whose reference solution is
 * partial or missing (their oracle trials are not judged) and whether to rescore once it ends.
 */
export const JobCalibration = z
  .object({
    noOracle: z.array(z.string()).default([]),
    rescore: z.boolean().default(true),
    mode: z.literal("policy").optional(),
    budgetMin: z.number().positive().max(30).optional(),
  })
  .refine((c) => (c.mode === "policy" ? c.budgetMin !== undefined : c.budgetMin === undefined), {
    message: "a policy integration check requires a total budget of at most 30 minutes",
  });

export type JobCalibration = z.infer<typeof JobCalibration>;

export const BenchSubmissionRequestId = z.uuid().transform((value) => value.toLowerCase());

/** CLI wait failed after the job ID was known. This does not describe a submission failure. */
export const BenchWaitFailure = z.strictObject({
  error: z.strictObject({
    kind: z.literal("wait_failed"),
    jobId: z.string(),
    requestId: BenchSubmissionRequestId.optional(),
    message: z.string(),
    status: z.number().int().optional(),
  }),
});

/** `POST /bench/calibrations`: sample tasks (or take the given ones) and calibrate them. */
const BenchmarkCalibrationRequest = z.strictObject({
  requestId: BenchSubmissionRequestId.optional(),
  benchmark: ProfileName,
  tasks: z.array(z.string()).default([]),
  sample: z.number().int().min(1).max(100).default(3),
  suite: z.string().optional(),
  seeds: z.number().int().min(1).max(10).default(2),
  oracle: z.boolean().default(true),
  rescore: z.boolean().default(true),
  timeoutMin: z.number().positive().optional(),
});

export const CalibrationRequest = z.union([
  BenchmarkCalibrationRequest,
  z.strictObject({
    requestId: BenchSubmissionRequestId.optional(),
    benchmark: ProfileName,
    policyRef: ProfileName,
    samplePlan: SamplePlan.refine((p) => p.items.length >= 2 && p.items.length <= 5, {
      message: "policy integration checks require a frozen plan of 2–5 episodes",
    }),
    budgetMin: z.number().positive().max(30).default(20),
    rescore: z.boolean().default(true),
    timeoutMin: z.number().positive().optional(),
  }),
]);

export type CalibrationRequest = z.infer<typeof CalibrationRequest>;

export type CalibrationRequestInput = z.input<typeof CalibrationRequest>;

export const CheckResult = z.enum(["passed", "failed", "not_run"]);

export type CheckResult = z.infer<typeof CheckResult>;

export const CalibrationCheck = z.object({
  name: z.string(),
  result: CheckResult,
  detail: z.string(),
  /** Trials the check failed on, for links to their evidence. */
  trials: z.array(z.string()).default([]),
});

export type CalibrationCheck = z.infer<typeof CalibrationCheck>;

/** A calibration job's judgement, computed from its trials whenever it is read. */
export const CalibrationReport = z.object({
  benchmark: z.string(),
  job: z.string(),
  tasks: z.array(z.string()),
  methods: z.array(z.string()),
  seeds: z.number().int(),
  /** `rescoring` also covers policy checks waiting for final resource cleanup. */
  phase: z.enum(["running", "rescoring", "done"]),
  checks: z.array(CalibrationCheck),
  /** Done, no check failed and at least one passed (`not_run` checks are listed, not counted). */
  calibrated: z.boolean(),
  /** Present only for sampled model-path checks; these do not calibrate benchmark score semantics. */
  mode: z.literal("policy").optional(),
  policyRef: ProfileName.optional(),
  samples: z.number().int().positive().optional(),
  /** Advisory checkpoint scope messages saved at submission. */
  policyWarnings: z.array(z.string()).optional(),
  budget: z
    .object({
      minutes: z.number().positive(),
      deadlineAt: z.string(),
      executionEndedAt: z.string().optional(),
      expiredAt: z.string().optional(),
    })
    .optional(),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  /** The benchmark checkout at submission, so a later change can be told apart. */
  source: z.object({ commit: z.string(), dirty: z.boolean() }).nullable(),
});

export type CalibrationReport = z.infer<typeof CalibrationReport>;

const CommonBenchJobSpec = z.object({
  name: z.string().max(200).optional(),
  workload: SchedulingWorkload.optional(),
  calibration: JobCalibration.optional(),
  /** Per method name: how the method came about (optional; design §7.2). */
  lineage: z.record(z.string(), MethodLineage).default({}),
  benchmark: ProfileName,
  /** Task ids; default: every supported task. */
  tasks: z.array(z.string()).default([]),
  methods: z.array(Method).min(1),
  /** Per-sample text variations are evaluation inputs, never part of the executable snapshot. */
  taskPrompts: z
    .record(
      z.string().min(1),
      z.strictObject({
        originalDigest: ContentDigest,
        selected: z.string().min(1).optional(),
      }),
    )
    .optional(),
  /** Adapter options, e.g. asi `promptLevel` (default b1). */
  options: z.record(z.string(), z.string()).default({}),
  checkpoint: CheckpointPolicy.optional(),
  /** Override the per-task solve timeout. */
  timeoutMin: z.number().positive().optional(),
});

export const BenchJobSpec = z
  .union([
    CommonBenchJobSpec.extend({
      seeds: z.number().int().min(1).max(100).default(1),
      samplePlan: z.never().optional(),
      batchSize: z.never().optional(),
    }),
    CommonBenchJobSpec.extend({
      seeds: z.never().optional(),
      samplePlan: SamplePlan,
      batchSize: z.number().int().min(2).max(256).optional(),
    }),
  ])
  .refine(
    (s) =>
      s.calibration?.mode !== "policy" ||
      Boolean(
        s.samplePlan &&
          s.samplePlan.items.length >= 2 &&
          s.samplePlan.items.length <= 5 &&
          s.methods.length === 1 &&
          s.methods[0]?.agent === "policy" &&
          s.batchSize === s.samplePlan.items.length,
      ),
    {
      message:
        "policy integration checks require 2–5 planned episodes, one policy and a fixed batch",
    },
  );

export type BenchJobSpec = z.infer<typeof BenchJobSpec>;

export type BenchJobSpecInput = z.input<typeof BenchJobSpec>;

export const BenchSubmissionIdentity = z.strictObject({
  requestId: BenchSubmissionRequestId,
  payloadDigest: ContentDigest,
});

export type BenchSubmissionIdentity = z.infer<typeof BenchSubmissionIdentity>;

export const BenchJobSubmission = BenchJobSpec.and(
  z.object({
    /** Retry identity, retained with the accepted Job; not part of its execution spec. */
    requestId: BenchSubmissionRequestId.optional(),
    tasksFile: TaskFileInput.optional(),
    taskSet: TaskSetDigest.optional(),
    /** Submission guard only; never persisted in BenchJob.spec. */
    expectedRevisions: z.record(ProfileName, z.string().regex(/^[a-f0-9]{12}$/)).optional(),
    /** Expected exact identities (`MethodIdentity.digest`) keyed by method name, for submission only. */
    expectedIdentities: z.record(ProfileName, ContentDigest).optional(),
    /** Expected method bundle content digests keyed by CLI method name, for submission only. */
    expectedBundleDigests: z.record(ProfileName, z.string().regex(/^[a-f0-9]{64}$/)).optional(),
    /** Reviewed policy snapshot digests keyed by method name, for submission only. */
    expectedPolicyDigests: z.record(ProfileName, ContentDigest).optional(),
    /** Reviewed benchmark registration digest, for submission only. */
    expectedBenchmarkDigest: ContentDigest.optional(),
    expectedBenchmarkContentDigest: ContentDigest.optional(),
  }),
);

export type BenchJobSubmissionInput = z.input<typeof BenchJobSubmission>;

/** Only check new requests. Retained specs and export metadata may carry legacy fields. */
export function submissionFieldIssue(raw: unknown, parsed: BenchJobSubmissionInput) {
  // Zod can drop a misspelled task list (selecting every task) or a method's version pin.
  const input = raw as BenchJobSubmissionInput;
  if (Object.keys(input).some((key) => !Object.hasOwn(parsed, key)))
    return "unknown submission field";
  for (const [i, method] of input.methods.entries()) {
    const normalized = parsed.methods[i];
    if (!normalized || Object.keys(method).some((key) => !Object.hasOwn(normalized, key)))
      return `methods[${i}]: unknown field`;
  }
}

export const Evaluation = z.enum(["valid", "invalid", "unknown"]);

export type Evaluation = z.infer<typeof Evaluation>;

/**
 * Kinds of review content the Web UI renders, each with its own built-in style. The set is closed:
 * an adapter picks a kind, it never sends markup or styles. Unknown kinds are kept and shown with
 * their `fallback` kind, else by file extension, else as text.
 */
export const REVIEW_KINDS = [
  "markdown",
  "image",
  "video",
  "text",
  "json",
  "table",
  "trajectory",
  "episode",
  "conversation",
  "tests",
] as const;

export type ReviewKind = (typeof REVIEW_KINDS)[number];

/** Row zero is the initial observation; later rows contain each action's resulting observation. */
export const GuiTrajectory = z
  .object({
    version: z.literal(1),
    completeness: z.enum(["complete", "environment-only", "truncated"]).optional(),
    sessionRunId: z.string().optional(),
    goal: z.string().max(100_000),
    steps: z
      .array(
        z.object({
          sessionStepIds: z.array(z.number().int().positive()).max(200).optional(),
          actionId: z.string().min(1).max(128).optional(),
          at: z.iso.datetime({ offset: true }).optional(),
          step: z.number().int().nonnegative(),
          screenshot: z
            .string()
            .min(1)
            .refine(
              (p) =>
                !/^[a-z][a-z\d+.-]*:/i.test(p) &&
                !p.includes("\\") &&
                !Array.from(p).some((char) => char.charCodeAt(0) < 32) &&
                p.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
              "screenshot must stay in the run output",
            ),
          action: z
            .string()
            .refine((action) => action.trim().length > 0, "action must not be blank")
            .nullable(),
          reward: z.number().nullable(),
          actionError: z.string().optional(),
          terminated: z.boolean().optional(),
          truncated: z.boolean().optional(),
          observation: z.string().optional(),
        }),
      )
      .min(1)
      .max(10001),
    stopReason: z.string().optional(),
  })
  .refine(
    (t) =>
      t.steps.every((s, i) => s.step === i && (i === 0 ? s.action === null : s.action !== null)),
    "trajectory must start with an initial observation and contain consecutive action steps",
  );

export type GuiTrajectory = z.infer<typeof GuiTrajectory>;

const LIMIT_TEXT = 20_000;

const clipText = (max: number) =>
  z.string().transform((s) => (s.length > max ? `${s.slice(0, max)}…` : s));

/** A file of the solve or verify run to show on the trial page. */
export const ReviewFile = z.looseObject({
  label: clipText(60),
  phase: z.enum(["solve", "verify"]),
  /** Relative to the run's output directory, without `..`. */
  path: z
    .string()
    .min(1)
    .refine(
      (p) => !p.startsWith("/") && !p.split("/").includes(".."),
      "path must stay in the output",
    ),
  /** One of REVIEW_KINDS, or a newer kind an older Orbit does not know (then `fallback` is used). */
  kind: z.string().max(40).optional(),
  fallback: z.enum(REVIEW_KINDS).optional(),
});

export type ReviewFile = z.infer<typeof ReviewFile>;

/** One graded criterion. */
export const ReviewItem = z.looseObject({
  criterion: clipText(4000),
  score: z.number().nullable().optional(),
  maxScore: z.number().optional(),
  weight: z.number().optional(),
  /** Free label, e.g. `text` / `image` / `test`. */
  type: clipText(40).optional(),
  reasoning: clipText(LIMIT_TEXT).optional(),
});

export type ReviewItem = z.infer<typeof ReviewItem>;

/**
 * What the trial page shows besides the score: files to render, graded items, and short key/value
 * details. Fields Orbit does not know are kept and listed under Details.
 */
export const Review = z.looseObject({
  files: z.array(ReviewFile).max(20).default([]),
  items: z.array(ReviewItem).max(500).default([]),
  /** Short facts shown as a key/value table (scorer model, attempts, ...). */
  details: z
    .record(z.string().max(80), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]))
    .refine((d) => Object.keys(d).length <= 50, "at most 50 details")
    .default({}),
});

export type Review = z.infer<typeof Review>;

/** Execution, evaluation and cleanup are separate: only `valid` scores enter means. */
/**
 * Why a trial produced no trustworthy result, as a closed set (design §7.3). Free-text issues keep
 * the detail; this field is for counting and filtering.
 */
export const FAILURE_KINDS = [
  "infra",
  "agent_install",
  "env_start",
  "env_step",
  "reset_failed",
  "sample_rejected",
  "policy_start",
  "policy_act",
  "server_unreachable",
  "call_watchdog",
  "resume_failed",
  "scorer_error",
  "judge_unavailable",
  "model_unavailable",
  "budget_exceeded",
] as const;

export const FailureKind = z.enum(FAILURE_KINDS);

export type FailureKind = z.infer<typeof FailureKind>;

/** How an interactive episode ended, when the adapter knows (GUI and embodied benchmarks). */
export const Episode = z.object({
  steps: z.number().int().nonnegative().optional(),
  terminated: z.boolean().optional(),
  truncated: z.boolean().optional(),
  /** Who or what ended it, e.g. `agent`, `step_limit`, `time_limit`, `success`. */
  endedBy: z.string().max(80).optional(),
  /** How success was signalled, e.g. `early_stop`, `hidden`, `final_state`. */
  successSignal: z.string().max(80).optional(),
});

export type Episode = z.infer<typeof Episode>;

/** Digests at scoring, indexed by review.files. Null means no readable replay at that index. */
const EnvironmentDigests = z.array(ContentDigest.nullable()).max(20);

export const Outcome = z.object({
  /** How the solve run ended (RunState, or `skipped`). */
  execution: z.string(),
  evaluation: Evaluation,
  score: z.number().nullable(),
  maxScore: z.number(),
  issues: z.array(z.string()),
  cleanup: z.enum(["pending", "done", "failed"]),
  /** What the adapter asked the trial page to show (null for older trials and adapters). */
  review: Review.nullable().default(null),
  environmentDigests: EnvironmentDigests.optional(),
  /** Adapter metrics of the trial (besides `score`); kept also when the score is not trusted. */
  metrics: z.record(z.string(), z.number()).optional(),
  /** Why the result is not trustworthy, when the classification or the adapter knows. */
  failure: FailureKind.optional(),
  episode: Episode.optional(),
});

export type Outcome = z.infer<typeof Outcome>;

/** A scoring of a trial that a rescore replaced: its verify run and outcome. */
export const Scoring = z.object({
  /** An in-job verifier retry still follows the original job's cancellation. */
  automaticRetry: z.literal(true).optional(),
  verifyRunId: z.string().nullable(),
  outcome: Outcome,
  endedAt: z.string().nullable(),
});

export type Scoring = z.infer<typeof Scoring>;

export const TrialState = z.enum(["pending", "solving", "verifying", "done"]);

/**
 * Who executed the benchmark's verification and whether it ran in an environment separate from the
 * solve. `orbit` verifies with a verify Run (separate) or the solve Run's `after` phase (shared);
 * `runner` means a trusted upstream runner verified inside the solve Run (no Orbit verify Run).
 */
export const TrialVerification = z.strictObject({
  by: z.enum(["orbit", "runner"]),
  environment: z.enum(["shared", "separate"]),
});

export type TrialVerification = z.infer<typeof TrialVerification>;

const AttemptSource = z.object({ jobId: z.string(), trialId: z.string() });

export const ExecutionAttempt = z.object({
  solveRunId: z.string().nullable(),
  verification: TrialVerification.optional(),
  source: AttemptSource.optional(),
  verifyRunId: z.string().nullable(),
  batch: BatchEpisode.optional(),
  outcome: Outcome.nullable(),
  history: z.array(Scoring),
});

export type ExecutionAttempt = z.infer<typeof ExecutionAttempt>;

export const Trial = z
  .object({
    id: z.string(),
    jobId: z.string(),
    task: z.string(),
    method: z.string(),
    state: TrialState,
    solveRunId: z.string().nullable(),
    verifyRunId: z.string().nullable(),
    batch: BatchEpisode.optional(),
    /** How the current solve is verified; absent on trials recorded before it was kept. */
    verification: TrialVerification.optional(),
    /** Original execution identity when imported from another job. */
    source: AttemptSource.optional(),
    /** Earlier attempts in adoption order, including failures before a Run was accepted. */
    priorAttempts: z.array(ExecutionAttempt).optional(),
    /** Notes gathered before the outcome (e.g. artifacts the solve run did not produce). */
    issues: z.array(z.string()).default([]),
    outcome: Outcome.nullable(),
    /**
     * Earlier scorings, oldest first. A rescore moves the current verify run and outcome here and
     * verifies the same solve run again; `verifyRunId` / `outcome` are always the latest.
     */
    history: z.array(Scoring).default([]),
    createdAt: z.string(),
    endedAt: z.string().nullable(),
  })
  .and(SampleIdentity);

export type Trial = z.infer<typeof Trial>;

export { trialRunIds } from "./metrics.ts";

/** References shown before the user confirmed removal, including retained attempts. */
export const BenchDeleteJob = z.strictObject({
  expectedRuns: z.array(z.string().min(1)),
  expectedTrials: z.number().int().nonnegative().optional(),
});
export type BenchDeleteJobInput = z.input<typeof BenchDeleteJob>;

/** Merge completed retries or append new tasks, preserving their evaluation validity. */
export const BenchConsolidate = z.strictObject({
  /** Import previously absent tasks, including invalid outcomes and their artifacts. */
  appendTasks: z.boolean().default(false),
  /** Allow proxy/host-network aliases of the same checkout and credential. */
  allowTransportDifferences: z.boolean().default(false),
  /** Adopt successful solves over failed attempts; retain completed invalid attempts over non-valid slots. */
  replaceFailed: z.boolean().default(false),
  sources: z.array(z.string().min(1)).default([]),
  pruneInvalid: z.boolean().default(false),
  dryRun: z.boolean().default(true),
  /** Digest of the preview the caller confirmed. */
  expect: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export type BenchConsolidateInput = z.input<typeof BenchConsolidate>;

export const BenchConsolidateResult = z.object({
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  dryRun: z.boolean(),
  adopted: z.array(
    z.object({
      task: z.string(),
      sourceJob: z.string(),
      sourceTrial: z.string(),
      trial: z.string(),
    }),
  ),
  /** Trials whose non-invalid outcomes became invalid because their Agent could not work. */
  reclassified: z.array(
    z.object({ job: z.string(), trial: z.string(), task: z.string(), kind: z.string() }),
  ),
  removedJobs: z.array(z.string()),
  removedRuns: z.array(z.string()),
  leftovers: z.array(z.string()),
});

export type BenchConsolidateResult = z.infer<typeof BenchConsolidateResult>;

/** Which finished trials of a job to score again (all of them when nothing is given). */
export const BenchRescore = z.strictObject({
  tasks: z.array(z.string()).default([]),
  methods: z.array(z.string()).default([]),
  trials: z.array(z.string()).default([]),
});

export type BenchRescoreInput = z.input<typeof BenchRescore>;

export const BenchRescoreResult = z.object({
  /** Trials now being verified again. */
  trials: z.array(z.string()),
  /** Matching trials left as they are, with why. */
  skipped: z.array(z.object({ trial: z.string(), reason: z.string() })),
});

export type BenchRescoreResult = z.infer<typeof BenchRescoreResult>;

export const BenchmarkContent = z.object({
  digest: ContentDigest,
  shared: z.array(InputPin),
  tasks: z.record(z.string(), InputPin),
});
export type BenchmarkContent = z.infer<typeof BenchmarkContent>;

const ReportReason = z.enum(["finished", "cancelled", "rescore", "consolidate", "backfill"]);

export const BenchJob = z.object({
  /** Set atomically with the result change and removed when the report is durable. */
  reportDue: z.object({ reason: ReportReason }).optional(),
  id: z.string(),
  submission: BenchSubmissionIdentity.optional(),
  /** Original selection before the first consolidation that appended tasks. */
  submittedTaskSet: TaskSetDigest.optional(),
  taskSet: TaskSetDigest.optional(),
  taskFile: TaskFileRecord.optional(),
  spec: BenchJobSpec,
  /** Non-secret registration fixed at submission; absent only for legacy jobs. */
  benchmarkSnapshot: Benchmark.optional(),
  /** Registration with resolved overrides, and dataset associations at submission. */
  benchmarkDigest: ContentDigest.optional(),
  datasets: z.array(ExperimentDataset).optional(),
  benchmarkContent: BenchmarkContent.optional(),
  benchmarkContentIssue: z.string().optional(),
  resolvedBindings: z.record(z.string(), ResolvedBinding).optional(),
  /** Checkpoint scope advisories recorded when this job was submitted. */
  policyWarnings: z.array(z.string()).optional(),
  capabilities: BenchCapabilities.optional(),
  /** The benchmark's own aggregation rule at submission, when its adapter declares one. */
  official: OfficialRule.optional(),
  /** Per method name: the content revision of the method at submission (design §7.2). */
  revisions: z
    .record(
      z.string(),
      z.lazy(() => MethodRevision),
    )
    .default({}),
  /** Per-task overrides read from the benchmark's resources file at submit (null without one). */
  resources: z.record(z.string(), ResourceOverride).nullable().default(null),
  /** Folder for organizing; the job's runs follow it. */
  folder: Folder.default(""),
  /** Metrics declared by the adapter at submit, `score` first (only `score` for older jobs). */
  metrics: z.array(MetricSpec).default([]),
  /** The benchmark checkout at submit (null outside git, or for older jobs). */
  source: z
    .object({ commit: z.string(), describe: z.string().nullable(), dirty: z.boolean() })
    .nullable()
    .default(null),
  state: z.enum(["running", "done", "cancelled"]),
  /**
   * A calibration job's rescore step, run by the daemon once its trials have ended: `started` while
   * rescoring, `done` afterwards (`note`: why it was skipped or partial). Cleanup ends separately.
   */
  rescore: z.object({ state: z.enum(["started", "done"]), note: z.string().optional() }).optional(),
  /** Execution (including scoring and automatic rescore) ended; cleanup may still be pending. */
  calibrationExecutionEndedAt: z.string().optional(),
  /** Budget exhaustion is durable across daemon restarts, including the automatic rescore phase. */
  calibrationExpiredAt: z.string().optional(),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
});

export type BenchJob = z.infer<typeof BenchJob>;

/** Current admission result. A check reserves no request, job or resources. */
export const BenchJobCheck = z.object({
  workload: SchedulingWorkload.optional(),
  benchmarkContentDigest: ContentDigest.optional(),
  benchmarkContentIssue: z.string().optional(),
  benchmark: ProfileName,
  tasks: z.array(z.string()),
  taskSet: TaskSetDigest,
  revisions: BenchJob.shape.revisions,
});
export type BenchJobCheck = z.infer<typeof BenchJobCheck>;

/** Null means no retained Job was found; a request may still be in flight. */
export const BenchSubmissionLookup = z.strictObject({ job: BenchJob.nullable() });

export type BenchSubmissionLookup = z.infer<typeof BenchSubmissionLookup>;

/** A metric over tasks (see `contracts/metrics.ts`): SE clustered by task, 95% CI. */
export const MetricStat = z.object({
  mean: z.number(),
  se: z.number().nullable(),
  ci: z.tuple([z.number(), z.number()]).nullable(),
  tasks: z.number().int(),
  trials: z.number().int(),
});

export type MetricStat = z.infer<typeof MetricStat>;

/** The benchmark's own aggregate of one method (design §7.3), next to Orbit's valid-only view. */
export const OfficialValue = z.object({
  metric: z.string(),
  value: z.number().nullable(),
  /** Samples in the denominator under the rule. */
  samples: z.number().int(),
  /** The method's full sample plan. Absent from earlier immutable reports. */
  planned: z.number().int().nonnegative().optional(),
  /** Invalid samples excluded by the rule and valid samples without the metric. */
  excluded: z.number().int().nonnegative().optional(),
  /** Planned samples that are pending, cancelled or lost. */
  missing: z.number().int(),
  /** At least one planned sample did not contribute to the score. */
  partial: z.boolean(),
});

export type OfficialValue = z.infer<typeof OfficialValue>;

export const MethodSummary = z.object({
  method: z.string(),
  trials: z.number().int(),
  valid: z.number().int(),
  invalid: z.number().int(),
  unknown: z.number().int(),
  pending: z.number().int(),
  /** Per metric name: mean over tasks of the per-task mean of valid trials; null without any. */
  metrics: z.record(z.string(), MetricStat.nullable()),
  /** Under the benchmark's own rule; absent when the adapter declares none. */
  official: OfficialValue.optional(),
});

export type MethodSummary = z.infer<typeof MethodSummary>;

/** The adopted verdict, including changes that do not affect the primary metric. */
export const ReportVerdict = z.object({
  execution: z.string(),
  score: z.number().nullable(),
  maxScore: z.number(),
  metrics: z.record(z.string(), z.number()).optional(),
  /** Content digest of the public review, when available. */
  review: z.string().optional(),
});
export type ReportVerdict = z.infer<typeof ReportVerdict>;

/** One planned sample in a report: the trial (attempt) whose result was used and its value. */
export const ReportEntry = z
  .object({
    trial: z.string(),
    /** Legacy `<task>#<seed>` or planned sampleRef, stable across retries and merges. */
    sample: z.string(),
    task: z.string(),
    solveRunId: z.string().nullable(),
    verifyRunId: z.string().nullable(),
    batch: z
      .object({
        id: z.string(),
        attemptId: z.string(),
        planDigest: z.string(),
        episodeId: z.string(),
        index: z.number().int().nonnegative(),
        size: z.number().int().positive(),
      })
      .optional(),
    /** `pending` when the trial has no outcome yet. */
    evaluation: z.enum(["valid", "invalid", "unknown", "pending"]),
    failure: FailureKind.optional(),
    /** The primary metric (Orbit's view uses valid entries only). */
    value: z.number().nullable(),
    /** One-based position in the retained attempts, then within that attempt's scorings. */
    attempt: z.number().int().positive().optional(),
    scoring: z.number().int().positive().optional(),
    cleanup: z.enum(["done", "pending", "failed", "missing"]).optional(),
    verdict: ReportVerdict.optional(),
    /**
     * Content digest of the solve Run's saved Agent trajectory when this revision was written: null
     * when it had none, absent in older revisions or when the Run predates trajectory digests.
     */
    trajectory: z.string().nullable().optional(),
    feedback: FeedbackRef.nullable().optional(),
    environmentDigests: EnvironmentDigests.optional(),
    /** Selected solve Run only; method totals also include prior attempts. */
    tokens: RunTokens.nullable().optional(),
  })
  .and(SampleIdentity);

export type ReportEntry = z.infer<typeof ReportEntry>;

/**
 * An immutable result of a job at one point (design §7.3): the plan it covers, the attempts it used
 * and both views. A rescore, merge or append writes a new revision; earlier ones are kept.
 */
export const BenchReport = z.object({
  jobId: z.string(),
  revision: z.number().int().min(1),
  createdAt: z.string(),
  reason: ReportReason,
  /** All referenced executions were present and cleaned up at publication. */
  deliverable: z.boolean().optional(),
  /** sha256 of the planned samples (tasks × seeds × methods); appending tasks changes it. */
  planDigest: z.string(),
  aggregator: z.string(),
  metric: z.string(),
  official: OfficialRule.nullable(),
  methods: z.array(
    z.object({
      method: z.string(),
      planned: z.number().int(),
      completed: z.number().int(),
      valid: z.number().int(),
      invalid: z.number().int(),
      unknown: z.number().int(),
      missing: z.number().int(),
      failures: z.record(z.string(), z.number().int()),
      orbit: MetricStat.nullable(),
      official: OfficialValue.nullable(),
      entries: z.array(ReportEntry),
      tokenUsage: TokenUsage.optional(),
      costs: z
        .array(
          z.object({
            run: z.string(),
            tasks: z.array(z.string()).min(1),
            complete: z.boolean(),
            wallSeconds: z.number().nonnegative().nullable(),
            tokens: RunTokens.nullable(),
          }),
        )
        .optional(),
    }),
  ),
});

export type BenchReport = z.infer<typeof BenchReport>;

/** Immutable revision metadata used by the version picker and the CLI history table. */
export const BenchReportVersion = BenchReport.pick({
  jobId: true,
  revision: true,
  createdAt: true,
  reason: true,
  deliverable: true,
  planDigest: true,
}).extend({
  methods: z.array(
    BenchReport.shape.methods.element.pick({
      method: true,
      planned: true,
      valid: true,
      missing: true,
    }),
  ),
});
export type BenchReportVersion = z.infer<typeof BenchReportVersion>;

const MaybeSeconds = z.number().nonnegative().nullable();
const RunMeasurement = z.object({
  reserved: z
    .object({ cpus: z.number(), memGB: z.number(), gpus: z.number() })
    .nullable()
    .optional(),
  remote: z.boolean(),
  cleanup: z.enum(["pending", "done", "failed"]),
  timedOut: z.boolean(),
  usage: RunUsage.nullable(),
  tokens: RunTokens.nullable(),
  at: z.object({
    mountsReady: z.string().nullable(),
    networkStart: z.string().nullable(),
    networkReady: z.string().nullable(),
    agentPrepare: z.string().nullable(),
    agentReady: z.string().nullable(),
    containerCreated: z.string().nullable(),
    containerRunning: z.string().nullable(),
    installEnded: z.string().nullable(),
    commandEnded: z.string().nullable(),
  }),
  install: z.enum(["installed", "failed"]).nullable(),
  seconds: z.object({
    image: MaybeSeconds,
    mounts: MaybeSeconds,
    network: MaybeSeconds,
    agentPrepare: MaybeSeconds,
    containerStart: MaybeSeconds,
    agentInstall: MaybeSeconds,
    command: MaybeSeconds,
    postCommand: MaybeSeconds,
    lease: MaybeSeconds,
  }),
  waits: z.array(
    z.object({
      at: z.string(),
      category: z.enum([
        "unattributed",
        "cpu",
        "memory",
        "gpu",
        "device",
        "startup",
        "concurrency",
        "protection",
        "disk",
        "other",
      ]),
      seconds: MaybeSeconds,
    }),
  ),
  after: AfterStatus.omit({ reason: true }).nullable(),
  phases: z.array(RunPhase.omit({ reason: true })),
});

export type RunMeasurement = z.infer<typeof RunMeasurement>;

const TimelineAnalysis = z.object({
  asOf: z.string(),
  benchmark: z.string(),
  benchmarkDigest: z.string().nullable(),
  methods: z.record(
    z.string(),
    z.object({ revision: z.string(), identity: z.string().nullable() }),
  ),
  report: z
    .object({ revision: z.number(), createdAt: z.string(), deliverable: z.boolean().nullable() })
    .nullable(),
  complete: z.boolean(),
  trialCount: z.number(),
  validExecuted: z.number(),
  measuredRuns: z.number(),
  peakLeases: z.number().nullable(),
  meanLeases: z.number().nullable(),
  executionSeconds: MaybeSeconds,
  lastTrialSeconds: MaybeSeconds,
  publicationSeconds: MaybeSeconds,
  validPerHour: z.number().nullable(),
  trials: z.array(
    z.object({
      id: z.string(),
      state: TrialState,
      evaluation: Evaluation.nullable(),
      imported: z.boolean(),
      solveRunId: z.string().nullable(),
      verifyRunId: z.string().nullable(),
      priorAttempts: z.number(),
      priorScorings: z.number(),
      releasedAt: z.string().nullable(),
    }),
  ),
});

export type TimelineAnalysis = z.infer<typeof TimelineAnalysis>;

/**
 * Where a job's wall-clock time went, per Run (design §4.2, scheduling M0): requests, measured
 * peaks and the timestamps of queueing, leasing, start, end and the release after cleanup.
 * Derived from Run records and events only; replays and profiles read this.
 */
export const TimelineRun = z.object({
  runId: z.string(),
  scheduling: SchedulingDecision.optional(),
  phase: z.string().nullable(),
  trials: z.array(z.string()),
  tasks: z.array(z.string()),
  method: z.string().nullable(),
  backend: z.enum(["docker", "process"]),
  state: z.string(),
  requested: z.object({ cpus: z.number(), memGB: z.number(), gpus: z.number() }),
  usage: z.object({ peakCpus: z.number(), meanCpus: z.number(), peakMemGB: z.number() }).nullable(),
  at: z.object({
    submitted: z.string(),
    leased: z.string().nullable(),
    imageReady: z.string().nullable(),
    containerStart: z.string().nullable(),
    started: z.string().nullable(),
    ended: z.string().nullable(),
    released: z.string().nullable(),
  }),
  /** Seconds: waiting for admission, from lease to running, running, and from end to release. */
  seconds: z.object({
    queue: z.number().nullable(),
    start: z.number().nullable(),
    run: z.number().nullable(),
    cleanup: z.number().nullable(),
  }),
  /** Distinct reasons the Run waited for admission, in order. */
  waitedFor: z.array(z.string()),
  measurement: RunMeasurement.optional(),
});

export type TimelineRun = z.infer<typeof TimelineRun>;

export const BenchTimeline = z.object({
  jobId: z.string(),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  runs: z.array(TimelineRun),
  schemaVersion: z.literal(2).optional(),
  analysis: TimelineAnalysis.optional(),
});

export type BenchTimeline = z.infer<typeof BenchTimeline>;

export const BenchJobRecord = z.object({ job: BenchJob });
export type BenchJobRecord = z.infer<typeof BenchJobRecord>;

export const BenchJobDetail = BenchJobRecord.extend({
  trials: z.array(Trial),
  summary: z.array(MethodSummary),
  /** For calibration jobs (`spec.calibration`). */
  calibration: CalibrationReport.optional(),
});

export type BenchJobDetail = z.infer<typeof BenchJobDetail>;

/** A read-only check of the original completion barrier, including every retained attempt. */
export const BenchJobPoll = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), jobId: z.string() }),
  z.object({
    status: z.literal("cleanup_failed"),
    jobId: z.string(),
    runs: z.array(z.string()).min(1),
  }),
  z.object({ status: z.literal("ready"), detail: BenchJobDetail }),
]);
export type BenchJobPoll = z.infer<typeof BenchJobPoll>;

export function benchWaitIssue(
  jobId: string,
  trials: Trial[],
  runs: Iterable<RunCompletion>,
): Exclude<BenchJobPoll, { status: "ready" }> | null {
  let pending = trials.some((t) => t.state !== "done" || t.outcome?.cleanup === "pending");
  const failed: string[] = [];
  for (const run of runs) {
    if (run.cleanup === "failed") failed.push(run.id);
    if (!isTerminal(run.state) || run.cleanup !== "done" || run.lease?.state === "active")
      pending = true;
  }
  if (failed.length) return { status: "cleanup_failed", jobId, runs: failed };
  return pending ? { status: "pending", jobId } : null;
}

export const BenchJobCursor = z.object({
  createdAt: z.string().min(1).max(128),
  id: z.string().min(1).max(256),
});

export type BenchJobCursor = z.infer<typeof BenchJobCursor>;

export const BenchJobFilter = z.object({
  limit: z.number().int().min(0).max(1000).optional(),
  before: BenchJobCursor.optional(),
  search: z.string().max(500).optional(),
  state: z.enum(["running", "verifying", "done", "cancelled"]).optional(),
});

export type BenchJobFilter = z.infer<typeof BenchJobFilter>;

export const BenchJobList = z.object({
  jobs: z.array(BenchJob.extend({ summary: z.array(MethodSummary) })),
  /** Older matching jobs; absent only in older daemon responses. */
  next: BenchJobCursor.nullable().optional(),
});

export type BenchJobList = z.infer<typeof BenchJobList>;

/** Reusing an Agent configuration needs its complete method but no sample inputs or results. */
export const BenchJobMethods = BenchJob.pick({ id: true }).extend({
  spec: CommonBenchJobSpec.pick({ name: true, benchmark: true, methods: true }),
});
export type BenchJobMethods = z.infer<typeof BenchJobMethods>;

export const BenchJobMethodsList = BenchJobList.extend({
  jobs: z.array(BenchJobMethods),
});
export type BenchJobMethodsList = z.infer<typeof BenchJobMethodsList>;

const MethodLabel = z.object({ name: Method.shape.name, agent: Method.shape.agent });

/** List views need method labels and progress, but no inputs or execution configuration. */
export const BenchJobHeader = BenchJob.pick({
  id: true,
  state: true,
  createdAt: true,
  endedAt: true,
  folder: true,
  reportDue: true,
  metrics: true,
}).extend({
  spec: CommonBenchJobSpec.pick({ name: true, benchmark: true }).extend({
    methods: z.array(MethodLabel).min(1),
    seeds: z.int().min(1).max(100).optional(),
    calibration: z.object({ mode: JobCalibration.shape.mode }).optional(),
  }),
});
export type BenchJobHeader = z.infer<typeof BenchJobHeader>;

/** Agent usage also needs the benchmark's required capabilities and external entrypoints. */
export const AgentUsageJob = BenchJobHeader.extend({
  capabilities: BenchJob.shape.capabilities,
  spec: BenchJobHeader.shape.spec.extend({
    methods: z.array(MethodLabel.extend({ entrypoint: Method.shape.entrypoint })).min(1),
  }),
});
export type AgentUsageJob = z.infer<typeof AgentUsageJob>;

/** Registration matching needs the content digest, without its per-task input pins. */
export const BenchCatalogJob = AgentUsageJob.extend({
  benchmarkSnapshot: BenchJob.shape.benchmarkSnapshot,
  benchmarkContent: BenchmarkContent.pick({ digest: true }).optional(),
  benchmarkContentIssue: BenchJob.shape.benchmarkContentIssue,
  revisions: BenchJob.shape.revisions,
  spec: BenchJobHeader.shape.spec.extend({ methods: BenchJobMethods.shape.spec.shape.methods }),
});
export type BenchCatalogJob = z.infer<typeof BenchCatalogJob>;

export const BenchJobSummaryList = BenchJobList.extend({
  jobs: z.array(BenchJobHeader.extend({ summary: z.array(MethodSummary) })),
});
export type BenchJobSummaryList = z.infer<typeof BenchJobSummaryList>;

/** A method that is not a calibration method, by what makes it the same method across jobs. */
export const CatalogMethod = z.object({
  /** `agent · model · effort` (or the external entrypoint). */
  key: z.string(),
  agent: z.string(),
  model: z.string().nullable(),
  jobs: z.number().int(),
  /** The latest job that ran it. */
  latest: z.object({
    job: z.string(),
    method: z.string(),
    createdAt: z.string(),
    state: z.string(),
    summary: MethodSummary,
  }),
});

export type CatalogMethod = z.infer<typeof CatalogMethod>;

/**
 * One registered benchmark on the catalog page (design §7.8): what it is and can run, whether its
 * integration was calibrated and which real methods ran.
 */
export const CatalogEntry = z.object({
  benchmark: Benchmark,
  /** The adapter's task listing (cached by the daemon); null until the first listing finished. */
  listing: z
    .object({
      /** Time the retained task list succeeded; failed rechecks do not advance it. */
      at: z.string(),
      benchmarkContentDigest: ContentDigest.optional(),
      benchmarkContentIssue: z.string().optional(),
      capabilities: BenchCapabilities.nullable(),
      metrics: z.array(MetricSpec),
      official: OfficialRule.nullable(),
      coverage: z.object({
        total: z.number().int(),
        supported: z.number().int(),
        suites: z.array(
          z.object({ suite: z.string(), total: z.number().int(), supported: z.number().int() }),
        ),
        reasons: z.array(
          z.object({ reason: z.string(), tasks: z.number().int(), suites: z.array(z.string()) }),
        ),
      }),
      /** Tasks with a full reference solution (`oracle` tag), when the adapter tags them. */
      oracleTasks: z.number().int().nullable(),
    })
    .nullable(),
  /** The listing's capabilities, else the newest job with matching registered settings. */
  capabilities: BenchCapabilities.nullable(),
  /**
   * What benchmark this registration is: its labels, else the adapter's declaration, else derived
   * from the registration (`source` says which). Entries with the same `identity.id` are one benchmark.
   */
  identity: BenchIdentity,
  identitySource: z.enum(["label", "adapter", "derived"]),
  /** Display union only; conjunctive filtering must use taxonomyGroups. */
  taxonomy: BenchTaxonomy.optional(),
  /** One group per identical resolved task descriptor; null counts are registration-only facts. */
  taxonomyGroups: z
    .array(
      z.object({
        taxonomy: BenchTaxonomy,
        taskCount: z.number().int().nonnegative().nullable(),
      }),
    )
    .optional(),
  /** The last listing failed (an earlier one may still be shown). */
  listingError: z.string().nullable(),
  /** A listing is being refreshed now. */
  refreshing: z.boolean(),
  /** Calibration jobs with matching registered settings, newest first (at most five). */
  calibrations: z.array(CalibrationReport),
  /** Model-path checks are separate from benchmark calibration. */
  policyChecks: z.array(CalibrationReport).optional(),
  /** All retained jobs under this registration name, including other/unknown settings. */
  jobs: z.number().int(),
  /** Registration settings only, not in-place file contents; absent in older daemon replies. */
  setupEvidence: z
    .object({
      matchingJobs: z.number().int().nonnegative(),
      otherJobs: z.number().int().nonnegative(),
      unknownJobs: z.number().int().nonnegative(),
    })
    .optional(),
  /** Evaluated methods with matching registered settings. */
  methods: z.array(CatalogMethod),
});

export type CatalogEntry = z.infer<typeof CatalogEntry>;

/** How a catalog integration executes tasks. Local runs use the registered adapter and config. */
export const BenchmarkExecution = z.enum(["harbor", "harbor-bridge", "native", "policy"]);
export type BenchmarkExecution = z.infer<typeof BenchmarkExecution>;

/** Product integrations shipped or documented by Orbit, independent of local runs and setup. */
export const SupportedBenchmark = z.object({
  id: BenchIdentity.shape.id,
  name: z.string(),
  description: z.string(),
  taxonomyGroups: z.array(z.object({ label: z.string(), taxonomy: BenchTaxonomy })).min(1),
  integrations: z
    .array(
      z.object({
        name: z.string(),
        url: z.url(),
        scope: z.string(),
        /** Stable within the family. Legacy daemons may omit per-route metadata. */
        id: BenchIdentity.shape.id.optional(),
        preparation: z.enum(["family", "import"]).optional(),
        suites: z.array(z.string()).optional(),
        registrationNames: z.array(z.string()).optional(),
        /** Absent on older daemons. Never infer this from an integration's display name. */
        execution: BenchmarkExecution.optional(),
      }),
    )
    .min(1),
  /** What was checked, on what scope, with a link to the evidence (facts, not a grade). */
  verification: z.object({
    detail: z.string(),
    url: z.url(),
  }),
  suites: z.array(z.string()),
  registrationNames: z.array(z.string()),
});

export type SupportedBenchmark = z.infer<typeof SupportedBenchmark>;

export const BenchCatalog = z.object({
  entries: z.array(CatalogEntry),
  supported: z.array(SupportedBenchmark).default([]),
});

export type BenchCatalog = z.infer<typeof BenchCatalog>;

/** Methods from several jobs side by side; columns are `<job>/<method>`. */
export const BenchCompare = z.object({
  /** Saved job metadata; absent on older daemons. */
  jobs: z.array(BenchJob).optional(),
  columns: z.array(
    z.object({
      key: z.string(),
      jobId: z.string(),
      method: z.string(),
      tokenUsage: TokenUsage.optional(),
    }),
  ),
  /** Metrics every compared job has (always `score`); the first job's primary one if shared. */
  metrics: z.array(MetricSpec),
  rows: z.array(
    z.object({
      task: z.string(),
      /** Evaluation counts per column: `valid/total` (empty when the column has no such trial). */
      counts: z.record(z.string(), z.string()),
      /** Per metric, per column: mean over the task's valid trials; null when none has a value. */
      values: z.record(z.string(), z.record(z.string(), z.number().nullable())),
    }),
  ),
  /**
   * Per metric: tasks with a value in every column (`paired`), and per column the mean over all its
   * tasks, over the paired tasks, and the paired difference to the first column.
   */
  stats: z.record(
    z.string(),
    z.object({
      pairedTasks: z.number().int(),
      pairedTaskIds: z.array(z.string()).optional(),
      /** Incompatible definitions or benchmarks still have individual, unpaired values. */
      unpairedReason: z.string().optional(),
      columns: z.record(
        z.string(),
        z.object({
          all: MetricStat.nullable(),
          paired: MetricStat.nullable(),
          diff: MetricStat.nullable(),
        }),
      ),
    }),
  ),
});

export type BenchCompare = z.infer<typeof BenchCompare>;

/** Measured solve use per task over one or more jobs, with a suggested resources entry. */
export const BenchUsageRow = z.object({
  task: z.string(),
  /** Solve runs with at least one measured resource; old servers counted usage objects. */
  runs: z.number().int(),
  /** All included finished solve attempts, including missing resource measurements. */
  totalRuns: z.number().int().nonnegative().optional(),
  memoryMeasuredRuns: z.number().int().nonnegative().optional(),
  cpuMeasuredRuns: z.number().int().nonnegative().optional(),
  /** Main-container request of the most recently created finished solve Run; Run ID breaks ties. */
  requested: ResourceOverride,
  /** Whole-Run peak, including services; no per-container coverage is implied. */
  peakMemGB: z.number().nullable(),
  peakGpuMemGB: z.number().nullable(),
  peakGpuMemPerCardGB: z.number().nonnegative().nullable().optional(),
  /** Runs with per-card evidence, including unambiguous historical single-card runs. */
  gpuMeasuredRuns: z.number().int().nonnegative().optional(),
  /** Whole-Run CPU peak, including services. */
  peakCpus: z.number().nullable(),
  meanCpus: z.number().nullable(),
  /** Longest solve run, in minutes. */
  maxMinutes: z.number().nullable(),
  /** Runs that ended out of memory / had processes killed for memory / timed out. */
  oomKilled: z.number().int(),
  oomKills: z.number().int(),
  timeouts: z.number().int(),
  /** Fields worth changing (empty when the request fits), and why. */
  suggest: ResourceOverride,
  notes: z.array(z.string()),
  tokenUsage: TokenUsage.optional(),
});

export type BenchUsageRow = z.infer<typeof BenchUsageRow>;

export const BenchUsage = z.object({ jobs: z.array(z.string()), rows: z.array(BenchUsageRow) });

export type BenchUsage = z.infer<typeof BenchUsage>;
