import { z } from "zod";
import { BenchmarkInput, BenchSubmissionRequestId, CalibrationCheck } from "./bench.ts";
import { ProfileName } from "./common.ts";

const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const ScenarioPath = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/)
  .refine((path) => path.split("/").every((part) => part && part !== "." && part !== ".."), {
    message: "Use a relative file path without empty, dot or parent segments",
  });
export const ScenarioFile = z.strictObject({
  path: ScenarioPath,
  content: z.string().max(65536),
});
export const ScenarioExpectedFile = ScenarioFile.extend({
  format: z.enum(["text", "json"]).default("text"),
}).superRefine((file, ctx) => {
  if (file.format !== "json") return;
  try {
    const pending = [JSON.parse(file.content) as unknown];
    while (pending.length) {
      const value = pending.pop();
      if (typeof value === "number" && !Number.isFinite(value))
        throw new Error("Non-finite JSON number");
      if (value && typeof value === "object") pending.push(...Object.values(value));
    }
  } catch {
    ctx.addIssue({
      code: "custom",
      path: ["content"],
      message: "Expected content must be valid JSON",
    });
  }
});
const uniquePaths = (files: { path: string }[]) =>
  files.every((file, index) =>
    files.every(
      (other, otherIndex) =>
        index === otherIndex ||
        (file.path !== other.path && !file.path.startsWith(`${other.path}/`)),
    ),
  );
export const ScenarioTask = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  title: z.string().min(1).max(160),
  instruction: z.string().min(1).max(16000),
  inputs: z.array(ScenarioFile).max(32).refine(uniquePaths, "Input file paths must not overlap"),
  expected: z
    .array(ScenarioExpectedFile)
    .min(1)
    .max(16)
    .refine(uniquePaths, "Output file paths must not overlap"),
});
export type ScenarioTask = z.infer<typeof ScenarioTask>;

export const ScenarioDraft = z
  .strictObject({
    version: z.literal(1),
    title: z.string().min(1).max(120),
    description: z.string().max(2000).default(""),
    image: z
      .string()
      .min(1)
      .max(240)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/)
      .default("python:3.12-slim"),
    tasks: z
      .array(ScenarioTask)
      .min(1)
      .max(100)
      .refine(
        (tasks) => new Set(tasks.map((task) => task.id)).size === tasks.length,
        "Task IDs must be unique",
      ),
    provenance: z.strictObject({
      kind: z.enum(["template", "authored"]),
      note: z.string().max(2000),
      parentDigest: Digest.optional(),
      sources: z.array(z.string().min(1).max(500)).max(50).default([]),
    }),
  })
  .refine(
    (draft) => new TextEncoder().encode(JSON.stringify(draft)).byteLength <= 4 * 1024 * 1024 - 1024,
    "Scenario must be at most 4 MiB as UTF-8 JSON",
  );
export type ScenarioDraft = z.infer<typeof ScenarioDraft>;

export const ScenarioTemplate = z.strictObject({
  kind: z.literal("data-processing"),
  difficulty: z.enum(["filter", "deduplicate", "aggregate"]).default("deduplicate"),
  tasks: z.number().int().min(1).max(50).default(6),
  rows: z.number().int().min(5).max(200).default(30),
  seed: z.number().int().min(0).max(2147483647).default(1),
  image: ScenarioDraft.shape.image,
});
export type ScenarioTemplate = z.infer<typeof ScenarioTemplate>;
export const ScenarioPreviewRequest = z.union([
  z.strictObject({ template: ScenarioTemplate }),
  z.strictObject({ draft: ScenarioDraft }),
]);
export type ScenarioPreviewRequest = z.input<typeof ScenarioPreviewRequest>;
export const ScenarioPreview = z.object({
  draft: ScenarioDraft,
  digest: Digest,
  taskCount: z.number().int(),
  inputFiles: z.number().int(),
  checks: z.number().int(),
});
export type ScenarioPreview = z.infer<typeof ScenarioPreview>;
export const ScenarioCreateRequest = z.strictObject({
  name: ProfileName,
  directory: z.string().min(1).max(4096),
  draft: ScenarioDraft,
  expectedDigest: Digest,
});
export type ScenarioCreateRequest = z.infer<typeof ScenarioCreateRequest>;
export const ScenarioCreated = z.object({
  name: ProfileName,
  directory: z.string(),
  digest: Digest,
  image: z.string(),
  files: z.array(z.string()),
  definition: BenchmarkInput,
  nextSteps: z.array(z.string()),
});
export type ScenarioCreated = z.infer<typeof ScenarioCreated>;
export const ScenarioInspectRequest = z.strictObject({
  directory: z.string().min(1).max(4096),
});
export type ScenarioInspectRequest = z.infer<typeof ScenarioInspectRequest>;
export const ScenarioInspection = z.strictObject({
  scenario: ScenarioCreated,
  preview: ScenarioPreview,
});
export type ScenarioInspection = z.infer<typeof ScenarioInspection>;
export const ScenarioCalibrationRequest = z
  .strictObject({
    sample: z.number().int().min(1).max(10).default(3),
    expectedDigest: Digest.optional(),
    requestId: BenchSubmissionRequestId.optional(),
  })
  .refine((request) => !request.requestId || Boolean(request.expectedDigest), {
    path: ["expectedDigest"],
    message: "expectedDigest is required with requestId to bind the reviewed scenario version",
  });
export type ScenarioCalibrationRequest = z.input<typeof ScenarioCalibrationRequest>;
export const ScenarioCalibration = z.object({
  job: z.string(),
  benchmark: z.string(),
  digest: Digest.nullable(),
  phase: z.enum(["running", "done"]),
  checks: z.array(CalibrationCheck),
  passed: z.boolean(),
});
export type ScenarioCalibration = z.infer<typeof ScenarioCalibration>;
export const ScenarioLatestCalibration = z.object({
  benchmark: ProfileName,
  digest: Digest,
  latest: ScenarioCalibration.nullable(),
});
export type ScenarioLatestCalibration = z.infer<typeof ScenarioLatestCalibration>;
