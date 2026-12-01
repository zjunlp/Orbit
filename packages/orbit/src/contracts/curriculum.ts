import { z } from "zod";
import { BenchJob, BenchReport, MethodRevision, MetricStat } from "./bench.ts";
import { GatePolicy, GateRecord, GateReportRef } from "./gate.ts";
import { Run } from "./runs.ts";

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const Round = z.strictObject({
  editorRun: z.string().min(1),
  training: z.array(GateReportRef).min(1).max(100),
  gate: z.string().min(1),
});
export const CurriculumInput = z.strictObject({
  name: z.string().trim().min(1).max(160),
  initial: GateReportRef,
  stages: z
    .array(
      z.strictObject({
        id: Id,
        template: GateReportRef,
        admission: z.array(GateReportRef).max(13).default([]),
        policy: GatePolicy,
        rounds: z.number().int().min(1).max(100),
        tokens: z.number().int().positive(),
      }),
    )
    .min(2)
    .max(12),
  orders: z
    .array(z.strictObject({ id: Id, stages: z.array(Id).min(2).max(12) }))
    .min(2)
    .max(12),
  replicates: z.number().int().min(1).max(20).default(1),
  finals: z
    .array(z.strictObject({ id: Id, baseline: GateReportRef }))
    .min(1)
    .max(12),
  finalTokens: z.number().int().positive(),
  editor: z.strictObject({
    model: z.string().min(1),
    effort: z.string().min(1),
    tokens: z.number().int().positive(),
  }),
});
export type CurriculumInput = z.input<typeof CurriculumInput>;

const Snapshot = z.strictObject({ job: BenchJob, report: BenchReport, method: z.string() });
export const CurriculumPlan = z.strictObject({
  id: z.string().min(1),
  createdAt: z.string().datetime(),
  digest: z.string().min(1),
  input: CurriculumInput,
  initial: MethodRevision,
  stages: z.array(
    z.strictObject({
      id: Id,
      evidence: Snapshot,
      admission: z.array(z.strictObject({ set: z.string(), evidence: Snapshot })),
    }),
  ),
  finals: z.array(z.strictObject({ id: Id, evidence: Snapshot })),
});
export type CurriculumPlan = z.infer<typeof CurriculumPlan>;

const Chain = {
  order: Id,
  replicate: z.number().int().min(1).max(20),
  supersedes: z.string().min(1).optional(),
};
export const CurriculumEvidenceInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("stage"),
    ...Chain,
    stage: z.number().int().min(0).max(11),
    rounds: z.array(Round).max(100),
    extraJobs: z.array(z.string().min(1)).max(1000).default([]),
    extraRuns: z.array(z.string().min(1)).max(1000).default([]),
    stop: z.enum(["rounds-complete", "budget", "editor-failed", "no-change", "user-stop"]),
  }),
  z.strictObject({
    kind: z.literal("final"),
    ...Chain,
    dataset: Id,
    report: GateReportRef,
    extraJobs: z.array(z.string().min(1)).max(1000).default([]),
    extraRuns: z.array(z.string().min(1)).max(1000).default([]),
  }),
]);
export type CurriculumEvidenceInput = z.input<typeof CurriculumEvidenceInput>;
export const CurriculumEvidence = z.strictObject({
  id: z.string().min(1),
  curriculum: z.string().min(1),
  createdAt: z.string().datetime(),
  input: CurriculumEvidenceInput,
  parent: z.string(),
  endpoint: z.string(),
  accepted: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  unknownRuns: z.array(z.string()),
  pendingJobs: z.array(z.string()).default([]),
  /** Round and cost accounting is complete; final evaluation coverage is derived separately. */
  complete: z.boolean(),
  jobs: z.array(BenchJob),
  reports: z.array(BenchReport),
  gates: z.array(GateRecord),
  runs: z.array(Run),
});
export type CurriculumEvidence = z.infer<typeof CurriculumEvidence>;
export const CurriculumBudgetBlocker = z.strictObject({
  kind: z.enum(["stage", "final"]),
  stage: z.number().int().min(0).nullable(),
  stageId: Id.nullable(),
  evidence: z.array(z.string().min(1)).min(1),
  charged: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  excess: z.number().int().positive(),
});
export type CurriculumBudgetBlocker = z.infer<typeof CurriculumBudgetBlocker>;
export const CurriculumNext = z.strictObject({
  order: Id,
  replicate: z.number().int(),
  status: z.enum(["stage", "final", "done", "blocked"]),
  parent: MethodRevision,
  stage: z.number().int().nullable(),
  benchmark: z.string().nullable(),
  template: Snapshot.nullable(),
  policy: GatePolicy.nullable(),
  rounds: z.number().int(),
  tokens: z.number().int(),
  /** Known recorded charges over frozen limits; unknown usage may still be outstanding. */
  budgetBlockers: z.array(CurriculumBudgetBlocker).default([]),
  reasons: z.array(z.string()),
  instructions: z.array(z.string()),
});
export type CurriculumNext = z.infer<typeof CurriculumNext>;
export const CurriculumView = z.strictObject({
  plan: CurriculumPlan,
  evidence: z.array(CurriculumEvidence),
  superseded: z.array(CurriculumEvidence),
  next: z.array(CurriculumNext),
  comparison: z.array(
    z.strictObject({
      order: Id,
      replicate: z.number().int(),
      dataset: Id,
      benchmark: z.string(),
      metric: z.string(),
      endpoint: z.string(),
      status: z.enum(["not_run", "unchanged", "measured", "incomplete"]),
      baseline: MetricStat.nullable(),
      result: MetricStat.nullable(),
      diff: MetricStat.nullable(),
      pairedTasks: z.number().int(),
      plannedTasks: z.number().int(),
      evidence: z.string().nullable(),
    }),
  ),
  notes: z.array(z.string()),
});
export type CurriculumView = z.infer<typeof CurriculumView>;
export const CurriculumList = z.strictObject({ plans: z.array(CurriculumPlan) });
export const CurriculumOptions = z.strictObject({
  reports: z.array(
    z.strictObject({
      ref: GateReportRef,
      benchmark: z.string(),
      registration: z.string(),
      name: z.string(),
      metric: z.string().min(1),
      revision: z.string(),
      tasks: z.number().int(),
      validTasks: z.number().int().nonnegative(),
      taskFile: z.string().nullable(),
      partition: z.enum(["evolve", "gate", "final"]).nullable(),
      createdAt: z.string(),
    }),
  ),
  policies: z.array(z.strictObject({ id: z.string(), policy: GatePolicy })),
});
export type CurriculumOptions = z.infer<typeof CurriculumOptions>;
