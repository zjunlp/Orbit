import { z } from "zod";

const AbsolutePath = z
  .string()
  .min(1)
  .refine((s) => s.startsWith("/") && !s.includes("\0"), {
    message: "must be an absolute path on the execution host",
  });
const NativeObject = z.record(z.string(), z.unknown()).nullable().optional();

/** A single native task; orchestration and round aggregation belong to HarnessGrad. */
export const HarnessgradTaskRequest = z
  .object({
    schema: z.literal("orbit.harnessgrad-task/1"),
    harness: AbsolutePath,
    task: z.object({ task_id: z.string().min(1).max(512) }).catchall(z.unknown()),
    context: z
      .object({ experiment: z.string().min(1).max(128), round: z.number().int().nonnegative() })
      .strict(),
    options: z
      .object({
        sandbox: z.literal(true).optional(),
        timeout_s: z.number().positive().nullable().optional(),
        verify_timeout_s: z.number().positive().nullable().optional(),
        setup: NativeObject,
        verifier: NativeObject,
        env: NativeObject,
        run_id: z.string().optional(),
        run_seed: z.string().optional(),
        trial_id: z.string().nullable().optional(),
        recordings_root: AbsolutePath.nullable().optional(),
        observation: NativeObject,
        harness_runtime_identity: NativeObject,
        dataset_runtime_identity: NativeObject,
        _expected_external: NativeObject,
        _private_paths: z.array(AbsolutePath).optional(),
      })
      .strict()
      .default({}),
    expected_harness_sha256: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type HarnessgradTaskRequest = z.infer<typeof HarnessgradTaskRequest>;
