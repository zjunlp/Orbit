import { z } from "zod";
import { RunSubmissionRequestId } from "./runs.ts";

/** SDK artifact protocol; native payloads are opaque to the daemon and its scheduler. */
export const TaskContext = z
  .object({
    experiment_id: z.string().min(1),
    evaluation_id: z.string().min(1),
    task_id: z.string().min(1),
    attempt: z.string().min(1),
  })
  .catchall(z.union([z.string(), z.number(), z.boolean(), z.null()]));
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const TaskRequest = z
  .object({
    schema: z.literal("orbit.task/1"),
    request_id: RunSubmissionRequestId,
    adapter: z.string().min(1),
    worker: z.string().regex(/^[\w.]+:[\w.]+$/),
    context: TaskContext,
    sdk_sha256: Sha256,
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();
export const TaskResult = z
  .object({
    schema: z.literal("orbit.task-result/1"),
    run_id: z.string().min(1),
    request_id: RunSubmissionRequestId,
    input_sha256: Sha256,
    adapter: z.string().min(1),
    context: TaskContext,
    status: z.enum(["completed", "error"]),
    result: z.record(z.string(), z.unknown()).nullable(),
    error: z.string().nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.status === "completed"
        ? value.result !== null && value.error === null
        : value.error !== null,
    { message: "completed tasks require a result; infrastructure errors require an error" },
  );
export type TaskRequest = z.infer<typeof TaskRequest>;
export type TaskResult = z.infer<typeof TaskResult>;
