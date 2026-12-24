import { z } from "zod";
import { BenchJobSubmission, BenchSubmissionRequestId } from "./bench.ts";
import { BenchIdentity } from "./benchmark.ts";
import { ProfileName } from "./common.ts";
import { ExperimentDataset } from "./datasets.ts";
import { ContentDigest } from "./embodied.ts";
import { MethodLineage } from "./method.ts";

export const ExperimentMethod = z.object({
  name: ProfileName,
  agent: z.string(),
  kind: z.enum(["agent", "external", "policy", "control"]),
  /** The CLI release that ran: the method's pin, else read from the CLI at submission. */
  agentVersion: z.string().nullable(),
  /** Whether the method pinned that release (`Method.agentVersion`). */
  pinned: z.boolean(),
  /** The CLI's own `--version` line at submission. */
  cliVersion: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  /** Auth profile name and kind; never the credential. */
  auth: z.string().nullable(),
  authKind: z.string().nullable(),
  bundleDigest: z.string().nullable(),
  revision: z.string().nullable(),
  identity: z
    .object({ digest: ContentDigest, exact: z.boolean(), inexact: z.array(z.string()) })
    .nullable(),
  lineage: MethodLineage.optional(),
});
export type ExperimentMethod = z.infer<typeof ExperimentMethod>;

export const ExperimentResult = z.object({
  method: z.string(),
  trials: z.number().int(),
  valid: z.number().int(),
  invalid: z.number().int(),
  /** Mean of per-task means of valid trials, per metric. */
  metrics: z.record(z.string(), z.number().nullable()),
  official: z.object({ metric: z.string(), value: z.number().nullable() }).optional(),
});

export const ExperimentJob = z.object({
  id: z.string(),
  name: z.string().optional(),
  folder: z.string(),
  state: z.string(),
  createdAt: z.string(),
  endedAt: z.string().nullable(),
  benchmark: z.object({
    registration: z.string(),
    identity: BenchIdentity.optional(),
    adapter: z.string(),
    path: z.string(),
    /** Digest of the declared benchmark inputs at submission (data, scoring code). */
    contentDigest: ContentDigest.optional(),
    contentIssue: z.string().optional(),
    source: z
      .object({ commit: z.string(), describe: z.string().nullable(), dirty: z.boolean() })
      .nullable(),
    /** Non-secret registration settings. */
    config: z.record(z.string(), z.string()),
  }),
  datasets: z.array(ExperimentDataset),
  tasks: z.object({
    count: z.number().int(),
    ids: z.array(z.string()),
    seeds: z.number().int().optional(),
    samplePlanItems: z.number().int().optional(),
  }),
  methods: z.array(ExperimentMethod),
  settings: z.object({
    timeoutMin: z.number().optional(),
    options: z.record(z.string(), z.string()),
    checkpoint: z.unknown().optional(),
    calibration: z.boolean(),
  }),
  results: z.array(ExperimentResult),
  /** A submission that reruns this evaluation with the same tasks, methods and Agent releases. */
  rerun: BenchJobSubmission,
  warnings: z.array(z.string()),
});
export type ExperimentJob = z.infer<typeof ExperimentJob>;

/** `orbit bench export-config`: what an evaluation ran with, and how to run it again. */
export const ExperimentConfig = z.object({
  kind: z.literal("orbit.experiment"),
  schemaVersion: z.literal(1),
  exportedAt: z.string(),
  orbit: z.object({ version: z.string(), node: z.string() }),
  jobs: z.array(ExperimentJob).min(1),
  /** Commands that prepare another node: pull datasets, install Agent releases, rerun. */
  setup: z.array(z.string()),
});
export type ExperimentConfig = z.infer<typeof ExperimentConfig>;

const RerunRequest = z.strictObject({ source: z.string(), requestId: BenchSubmissionRequestId });

/** The request in error may already be retained if its reply was lost. */
export const ExperimentRerunFailure = z.strictObject({
  error: RerunRequest.extend({ message: z.string(), jobId: z.string().optional() }),
  accepted: z.array(RerunRequest.extend({ jobId: z.string() })),
  remaining: z.array(RerunRequest),
  /** Null when the daemon returned a Job without a matching submission identity. */
  resume: z.string().min(1).nullable(),
});
