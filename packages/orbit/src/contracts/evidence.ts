import { z } from "zod";
import { AtifOrbit, AtifTrajectory } from "./atif.ts";
import { FailureKind, ReportVerdict, ReviewFile, ReviewItem } from "./bench.ts";
import { FeedbackRef } from "./candidate.ts";
import { Artifact } from "./records.ts";
import { RunTokens } from "./runs.ts";
import { EnvironmentKind, EnvironmentTrajectory } from "./trajectory.ts";
import { ChatTrajectory } from "./trajectory-export.ts";

/** Evidence a report sample can carry besides its scores. Not every benchmark produces each one. */
export const EVIDENCE_KINDS = [
  "agent_trajectory",
  "environment_trajectory",
  "solve_feedback",
  "artifacts",
  "verification",
  "usage",
] as const;
export const EvidenceKind = z.enum(EVIDENCE_KINDS);
export type EvidenceKind = z.infer<typeof EvidenceKind>;

/**
 * `available` and `truncated` can be delivered (`truncated`: the source itself is incomplete).
 * `missing`: never recorded. `unconvertible`: recorded but conversion failed. `unavailable`: no
 * longer readable (deleted, worker unreachable). `changed`: what the revision pinned was replaced
 * and is gone. `out_of_scope`: a shared Run also holds samples outside the selection. `unsupported`:
 * this benchmark or format does not produce it. `withheld`: delivery checks found secret patterns.
 */
export const EvidenceStatus = z.enum([
  "available",
  "truncated",
  "missing",
  "unconvertible",
  "unavailable",
  "changed",
  "out_of_scope",
  "unsupported",
  "withheld",
]);
export type EvidenceStatus = z.infer<typeof EvidenceStatus>;

const Names = z.array(z.string().min(1).max(1000)).max(10_000).default([]);

/** One selection over one published report revision; queries and exports share it. */
export const EvidenceSelection = z.strictObject({
  job: z.string().min(1),
  /** A published revision; the latest when omitted. */
  reportRevision: z.number().int().min(1).optional(),
  methods: Names,
  tasks: Names,
  trials: Names,
  /** Report sample keys: the legacy `<task>#<seed>` or the planned sampleRef. */
  samples: Names,
  validOnly: z.boolean().default(false),
  outcome: z.enum(["pass", "fail"]).optional(),
});
export type EvidenceSelection = z.infer<typeof EvidenceSelection>;

export const EvidenceQuery = EvidenceSelection.extend({
  include: z.array(EvidenceKind).max(EVIDENCE_KINDS.length).default([]),
  /** Inline included trajectories (Agent and environment documents), not only their references. */
  content: z.boolean().default(false),
  format: z.enum(["atif", "chat-jsonl"]).default("atif"),
  reasoning: z.enum(["raw", "summary", "none"]).default("summary"),
  sensitiveText: z.enum(["reject", "redact"]).default("reject"),
  cursor: z.string().max(4096).optional(),
  /** Samples per page; a page with content also ends early at its byte budget. */
  limit: z.number().int().min(1).max(1000).default(100),
});
export type EvidenceQuery = z.infer<typeof EvidenceQuery>;
export type EvidenceQueryInput = z.input<typeof EvidenceQuery>;

const Item = { status: EvidenceStatus, reason: z.string().optional() };

export const AgentTrajectoryEvidence = z.strictObject({
  ...Item,
  run: z.string().nullable(),
  /** Whether a report revision pinned this version (else the Run's current trajectory). */
  pinned: z.boolean(),
  digest: z.string().optional(),
  steps: z.number().int().nonnegative().optional(),
  completeness: AtifOrbit.shape.completeness.optional(),
  /** Other samples share this Run's session; it is only delivered when all are selected. */
  shared: z.boolean(),
  content: z.union([AtifTrajectory, z.array(ChatTrajectory)]).optional(),
  /** Number of values omitted under `sensitiveText: "redact"`. */
  redactions: z.number().int().nonnegative().optional(),
});
export type AgentTrajectoryEvidence = z.infer<typeof AgentTrajectoryEvidence>;

export const EnvironmentFileEvidence = z.strictObject({
  ...Item,
  label: z.string(),
  phase: z.enum(["solve", "verify"]),
  path: z.string(),
  kind: EnvironmentKind,
  run: z.string().nullable(),
  /** False for older reports and live exports without recorded file digests. */
  pinned: z.boolean().optional(),
  digest: z.string().optional(),
  content: EnvironmentTrajectory.optional(),
});
export const EnvironmentTrajectoryEvidence = z.strictObject({
  ...Item,
  files: z.array(EnvironmentFileEvidence),
});
export type EnvironmentTrajectoryEvidence = z.infer<typeof EnvironmentTrajectoryEvidence>;

export const SolveFeedbackEvidence = z.strictObject({
  ...Item,
  run: z.string().nullable(),
  file: FeedbackRef.optional(),
  content: z.string().optional(),
});
export type SolveFeedbackEvidence = z.infer<typeof SolveFeedbackEvidence>;

export const ArtifactsEvidence = z.strictObject({
  ...Item,
  runs: z.array(
    z.strictObject({
      run: z.string(),
      phase: z.enum(["solve", "verify"]),
      files: z.array(Artifact),
      truncated: z.boolean(),
    }),
  ),
});
export type ArtifactsEvidence = z.infer<typeof ArtifactsEvidence>;

export const VerificationEvidence = z.strictObject({
  ...Item,
  by: z.enum(["orbit", "runner"]).optional(),
  environment: z.enum(["shared", "separate"]).optional(),
  /** The job and trial a merged attempt came from. */
  source: z.strictObject({ jobId: z.string(), trialId: z.string() }).optional(),
  verdict: ReportVerdict.nullable(),
  /** The adapter's public review, when it still matches the digest the revision froze. */
  review: z
    .strictObject({
      items: z.array(ReviewItem),
      details: z.record(z.string(), z.unknown()),
      files: z.array(ReviewFile),
    })
    .optional(),
});
export type VerificationEvidence = z.infer<typeof VerificationEvidence>;

export const UsageEvidence = z.strictObject({
  ...Item,
  run: z.string().nullable(),
  wallSeconds: z.number().nullable(),
  tokens: RunTokens.nullable(),
  /** Tasks whose samples share this Run: count its cost once across them. */
  tasks: z.array(z.string()),
  complete: z.boolean(),
});
export type UsageEvidence = z.infer<typeof UsageEvidence>;

export const EvidenceSample = z.strictObject({
  /** Position among the revision's samples; pages and exports keep this order. */
  position: z.number().int().nonnegative(),
  method: z.string(),
  trial: z.string(),
  task: z.string(),
  sample: z.string(),
  seed: z.number().int().optional(),
  sampleRef: z.string().optional(),
  batch: z
    .strictObject({
      id: z.string(),
      index: z.number().int().nonnegative(),
      size: z.number().int().positive(),
    })
    .optional(),
  evaluation: z.enum(["valid", "invalid", "unknown", "pending"]),
  failure: FailureKind.optional(),
  /** The report's primary metric. */
  value: z.number().nullable(),
  verdict: ReportVerdict.nullable(),
  /** `pass` / `fail` for valid scored samples; otherwise null with `unclassified` saying why. */
  outcome: z.enum(["pass", "fail"]).nullable(),
  unclassified: z.enum(["not_valid", "unscored", "unverifiable"]).optional(),
  /** The revision's one-based attempt and scoring positions and frozen cleanup (absent if older). */
  attempt: z.number().int().positive().optional(),
  scoring: z.number().int().positive().optional(),
  cleanup: z.enum(["done", "pending", "failed", "missing"]).optional(),
  solveRunId: z.string().nullable(),
  verifyRunId: z.string().nullable(),
  evidence: z.strictObject({
    agent_trajectory: AgentTrajectoryEvidence.optional(),
    environment_trajectory: EnvironmentTrajectoryEvidence.optional(),
    solve_feedback: SolveFeedbackEvidence.optional(),
    artifacts: ArtifactsEvidence.optional(),
    verification: VerificationEvidence.optional(),
    usage: UsageEvidence.optional(),
  }),
});
export type EvidenceSample = z.infer<typeof EvidenceSample>;

export const EvidencePage = z.strictObject({
  job: z.string(),
  reportRevision: z.number().int().min(1),
  metric: z.string(),
  /** Whether the revision's adopted Runs met the cleanup condition when it was published. */
  deliverable: z.boolean().optional(),
  /** Over the whole selection, not only this page. */
  counts: z.strictObject({
    planned: z.number().int().nonnegative(),
    matched: z.number().int().nonnegative(),
    excluded: z.record(z.string(), z.number().int().nonnegative()),
  }),
  samples: z.array(EvidenceSample),
  /** Continue with the same selection; null after the last sample. */
  nextCursor: z.string().nullable(),
});
export type EvidencePage = z.infer<typeof EvidencePage>;
